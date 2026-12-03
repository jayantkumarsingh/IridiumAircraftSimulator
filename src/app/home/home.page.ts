import { ChangeDetectorRef, Component, ElementRef, NgZone, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { circle as createCircle, divIcon, icon, map, marker, polyline, tileLayer } from 'leaflet';
import type { Circle, LatLngLiteral, Map as LeafletMap, Marker, Polyline } from 'leaflet';
import { Platform, ToastController, LoadingController } from "@ionic/angular";
import { SatelliteProviderService } from '../services/satellite.provider.service';
import type { SatelliteNetwork } from '../services/satellite.provider.service';
import { parseInmarsatCsv } from '../services/gp-csv';
import type { SatelliteOrbit } from '../services/gp-csv';
import { firstValueFrom, Subscription } from 'rxjs';
import { json2satrec, twoline2satrec } from 'satellite.js/dist/io';
import { gstime, propagate } from 'satellite.js/dist/propagation';
import { degreesLat, degreesLong, ecfToLookAngles, eciToEcf, eciToGeodetic } from 'satellite.js/dist/transforms';
import type { EcfVec3, GeodeticLocation, SatRec } from 'satellite.js';
import { bodyDirection, drawAirframe, isBlocked, mounts } from './airframe';
import { parseFlightTrack } from './flight-track';
import type { FlightPosition, FlightTrack } from './flight-track';
import { antennaPower, validAntenna } from './antenna-performance';
import type { Antenna, AntennaLink } from './antenna-performance';


const EARTH_RADIUS_KM = 6371;
const KILOMETERS_PER_FOOT = 0.0003048;
const MERCATOR_MARKER_LIMIT = 84;
const MAP_TILE_SIZE_PX = 256;
const IRIDIUM_CENTER_FREQUENCY_MHZ = 1621.25;
const INMARSAT_DOWNLINK_REFERENCE_MHZ = 1542;
const RADIANS_PER_DEGREE = Math.PI / 180;

interface SatellitePosition {
  center: LatLngLiteral;
  altitudeKm: number;
  earthFixed: EcfVec3<number>;
}

interface SatelliteDetails {
  name: string;
  orbit: SatRec;
  position: SatellitePosition;
}

interface AntennaSample {
  time: number;
  link: AntennaLink | null;
}

@Component({
  selector: 'app-home',
  standalone: false,
  templateUrl: 'home.page.html',
  styleUrls: ['home.page.scss'],
})
export class HomePage implements OnInit, OnDestroy{

  map: LeafletMap;
  loadingSatellites = false;
  network: SatelliteNetwork = 'iridium';
  private markerTimer: number;
  private markerClicks = new Subscription();
  private tracked: (SatelliteDetails & { marker: Marker })[] = [];
  selected: SatelliteDetails;
  showSatellite = false;
  showLocation = true;
  minimumElevation = 20;
  private manualObserver: GeodeticLocation;
  private manualAircraftMode = false;
  flightTrack?: FlightTrack;
  flightFilename = '';
  flightError = '';
  importingFlight = false;
  flightTime = 0;
  playbackSpeed = 1;
  flightPosition?: FlightPosition;
  private flightRoute?: Polyline;
  private flightMarker?: Marker;
  private playbackTimer?: number;
  private loadedOrbits: SatelliteOrbit[] = [];

  readonly antennaControls = [
    { key: 'gainDbi', label: 'Peak gain (dBi)' },
    { key: 'beamwidth', label: 'Half-power beamwidth (°)' },
    { key: 'azimuth', label: 'Pointing azimuth (°)' },
    { key: 'elevation', label: 'Pointing elevation (°)' },
    { key: 'cableLossDb', label: 'Cable loss (dB)' }
  ] as const;
  antenna: Omit<Antenna, 'mount'> = { gainDbi: 3, beamwidth: 120, azimuth: 0, elevation: 90, cableLossDb: 1 };
  antennaEirpDbm: number | null = null;
  antennaSensitivityDbm: number | null = null;
  private antennaRun?: {
    track?: FlightTrack;
    orbits: SatelliteOrbit[];
    observer: GeodeticLocation;
    samples: AntennaSample[];
  };

  get canEvaluateAntenna() {
    return this.aircraftMode && !!this.observer && this.loadedOrbits.length > 0
      && Number.isFinite(this.antennaEirpDbm) && Number.isFinite(this.antennaSensitivityDbm)
      && validAntenna({ ...this.antenna, mount: this.mountIndex });
  }

  get antennaSamples() {
    const run = this.antennaRun;
    return this.aircraftMode && run && run.track === this.flightTrack
      && run.orbits === this.loadedOrbits && (run.track || run.observer === this.observer)
      ? run.samples : undefined;
  }

  get antennaThresholdCount() {
    return this.antennaSamples?.filter(({ link }) => link && link.marginDb >= 0).length ?? 0;
  }

  clearAntennaResults() {
    this.antennaRun = undefined;
  }

  evaluateAntenna() {
    const eirp = this.antennaEirpDbm;
    const sensitivity = this.antennaSensitivityDbm;
    if (!this.canEvaluateAntenna || eirp === null || sensitivity === null) {
      return;
    }
    const antenna = { ...this.antenna, mount: this.mountIndex };
    const track = this.flightTrack;
    const intervals = track ? Math.min(240, Math.ceil((track.end - track.start) / 30000)) : 0;
    const times = track && intervals > 0
      ? Array.from({ length: intervals + 1 }, (_, index) =>
        Math.round(track.start + (track.end - track.start) * index / intervals))
      : [track?.start ?? Date.now()];
    this.antennaRun = {
      track,
      orbits: this.loadedOrbits,
      observer: this.observer,
      samples: times.map(timestamp => {
        const time = new Date(timestamp);
        const gmst = gstime(time);
        const flightPosition = track?.positionAt(timestamp);
        const observer = flightPosition ? this.flightObserver(flightPosition) : this.observer;
        let link: AntennaLink | null = null;
        for (const { name, orbit } of this.loadedOrbits) {
          const position = this.getPosition(orbit, time, gmst);
          if (!position) {
            continue;
          }
          const { azimuth, elevation, pathLossDb } = this.getLook(position, observer);
          if (elevation < this.minimumElevation || pathLossDb === null) {
            continue;
          }
          const direction = this.aircraftDirection(azimuth, elevation, flightPosition);
          const powerDbm = antennaPower(antenna, direction, eirp, pathLossDb);
          if (powerDbm !== null && (!link || powerDbm > link.powerDbm)) {
            link = { satellite: name, powerDbm, marginDb: powerDbm - sensitivity };
          }
        }
        return { time: timestamp, link };
      })
    };
  }

  get observer(): GeodeticLocation {
    return this.flightPosition ? this.flightObserver(this.flightPosition) : this.manualObserver;
  }

  set observer(position: GeodeticLocation) {
    this.manualObserver = position;
  }

  get aircraftMode() {
    return !!this.flightPosition || this.manualAircraftMode;
  }

  get aircraftHeading() {
    return this.flightPosition?.heading ?? this.aircraft.heading;
  }

  get playingFlight() {
    return this.playbackTimer !== undefined;
  }

  get forecastEndMinute() {
    return this.forecast.at(-1)?.minute ?? 0;
  }
  skyHeadingUp = true;
  readonly mounts = mounts;
  mountIndex = 0;
  airframePreviewView: 'top' | 'side' = 'top';
  private aircraftPreview?: HTMLCanvasElement;
  @ViewChild('airframePreview') set airframePreview(element: ElementRef<HTMLCanvasElement> | undefined) {
    this.aircraftPreview = element?.nativeElement;
    this.redrawAirframe();
  }

  setAirframePreviewView(view: 'top' | 'side') {
    this.airframePreviewView = view;
    this.redrawAirframe();
  }

  private redrawAirframe() {
    if (this.aircraftPreview) {
      drawAirframe(this.aircraftPreview, this.mountIndex, this.airframePreviewView);
    }
  }

  readonly aircraftControls = [
    { key: 'altitudeFeet', label: 'Altitude (ft)', min: 0, max: 65617, step: 1 },
    { key: 'heading', label: 'Heading (° true)', min: 0, max: 359, step: 1 },
    { key: 'pitch', label: 'Pitch (°)', min: -90, max: 90, step: 1 },
    { key: 'roll', label: 'Bank (°)', min: -180, max: 180, step: 1 }
  ] as const;
  aircraft = { altitudeFeet: 32808, heading: 0, pitch: 0, roll: 0 };
  blocked: HomePage['visible'] = [];
  mountForecast: { minimum: number; average: number }[] = [];
  locationSource: 'device' | 'custom';
  pickingLocation = false;
  private locationMarker: Marker;
  locating = false;
  locationError = '';
  visible: { name: string; elevation: number; azimuth: number; pathLossDb: number | null; x: number; y: number }[] = [];
  forecast: { minute: number; count: number }[] = [];
  forecastMax = 1;
  showAllFootprints = false;
  private footprints = new Map<SatRec, Circle>();
  private footprintVisible = false;
  private mapResizeObserver?: ResizeObserver;
  private destroyed = false;
  constructor(
    private zone: NgZone,
    private changeDetector: ChangeDetectorRef,
    public plt: Platform,
    public loadingCtrl: LoadingController,
    public toastCtrl: ToastController,
    public satDataProvider:SatelliteProviderService)
  { }

  public ngOnInit() {
    this.plt.ready().then(() => {
      if (!this.destroyed) {
        this.initMap();
      }
    });
  }
  ngOnDestroy() {
    this.destroyed = true;
    this.pauseFlight();
    this.mapResizeObserver?.disconnect();
    this.map?.remove();
    this.markerClicks.unsubscribe();
    window.clearInterval(this.markerTimer);
  }

  async importFlight(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = '';
    if (!file || this.importingFlight || this.loadingSatellites || !this.map) {
      return;
    }
    this.importingFlight = true;
    this.flightError = '';
    try {
      const track = parseFlightTrack(await file.text());
      if (this.destroyed) {
        return;
      }
      this.clearFlightLayers();
      window.clearInterval(this.markerTimer);
      this.flightTrack = track;
      this.flightFilename = file.name;
      this.pickingLocation = false;
      this.locationMarker?.setOpacity(0);
      let longitude = track.samples[0].lng;
      const route = track.samples.map(sample => {
        longitude = this.nearestLongitude(sample.lng, longitude);
        return { lat: sample.lat, lng: longitude };
      });
      this.flightRoute = polyline(route, { color: '#39b6dc', weight: 4, interactive: false }).addTo(this.map);
      this.map.fitBounds(this.flightRoute.getBounds(), { padding: [36, 36], maxZoom: 10 });
      this.seekFlight(track.start);
      if (!this.loadedOrbits.length) {
        await this.loadSatellites();
      }
    } catch (error) {
      this.flightError = error instanceof Error ? error.message : 'Unable to read the KML file.';
    } finally {
      this.importingFlight = false;
      this.changeDetector.markForCheck();
    }
  }

  seekFlight(timestamp: number) {
    const track = this.flightTrack;
    this.flightTime = Math.max(track.start, Math.min(track.end, timestamp));
    this.flightPosition = track.positionAt(this.flightTime);
    const { lat, lng, heading } = this.flightPosition;
    const position = this.markerPosition({ lat, lng: this.nearestLongitude(lng, this.map.getCenter().lng) });
    if (!this.flightMarker) {
      this.flightMarker = marker(position, {
        icon: divIcon({
          className: 'flight-aircraft-marker',
          html: '<span aria-hidden="true" style="display:block; width:100%; height:100%; ' +
            'background:#343a40; transform:rotate(var(--flight-heading, 0deg)); ' +
            'clip-path:polygon(50% 0,57% 12%,57% 36%,100% 65%,100% 77%,57% 61%,57% 81%,' +
            '74% 92%,74% 100%,50% 92%,26% 100%,26% 92%,43% 81%,43% 61%,0 77%,0 65%,43% 36%,43% 12%);"></span>',
          iconSize: [32, 32]
        }),
        title: 'Replay aircraft',
        interactive: false,
        keyboard: false,
        zIndexOffset: 1000
      }).addTo(this.map);
    }
    this.flightMarker.setLatLng(position);
    this.flightMarker.getElement()?.style.setProperty('--flight-heading', heading + 'deg');
    this.updateMarkers(new Date(this.flightTime), true);
  }

  toggleFlightPlayback() {
    if (this.playingFlight) {
      this.pauseFlight();
      return;
    }
    if (this.flightTime === this.flightTrack.end) {
      this.seekFlight(this.flightTrack.start);
    }
    let lastFrame = performance.now();
    this.playbackTimer = window.setInterval(() => {
      const now = performance.now();
      this.seekFlight(this.flightTime + (now - lastFrame) * this.playbackSpeed);
      lastFrame = now;
      if (this.flightTime === this.flightTrack.end) {
        this.pauseFlight();
      }
    }, 250);
  }

  closeFlight() {
    this.clearFlightLayers();
    this.flightTrack = undefined;
    this.flightPosition = undefined;
    this.flightError = '';
    this.locationMarker?.setOpacity(1);
    if (this.loadedOrbits.length) {
      this.renderSatellites();
    }
    if (!this.observer) {
      this.visible = [];
      this.blocked = [];
      this.forecast = [];
      this.mountForecast = [];
    }
  }

  private pauseFlight() {
    window.clearInterval(this.playbackTimer);
    this.playbackTimer = undefined;
  }

  private clearFlightLayers() {
    this.pauseFlight();
    this.flightRoute?.remove();
    this.flightRoute = undefined;
    this.flightMarker?.remove();
    this.flightMarker = undefined;
  }

  private nearestLongitude(longitude: number, reference: number): number {
    return longitude + 360 * Math.round((reference - longitude) / 360);
  }

  private flightObserver(position: FlightPosition): GeodeticLocation {
    return { latitude: position.lat * RADIANS_PER_DEGREE, longitude: position.lng * RADIANS_PER_DEGREE,
      height: position.altitudeMeters / 1000 };
  }

  private getPosition(orbit: SatRec, time: Date, gmst: number): SatellitePosition | undefined {
    const position = propagate(orbit, time)?.position;
    if (!position || typeof position !== 'object') {
      return;
    }

    const coordinates = eciToGeodetic(position, gmst);
    const latitude = degreesLat(coordinates.latitude);
    const longitude = degreesLong(coordinates.longitude);
    if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
      return {
        center: { lat: latitude, lng: longitude },
        altitudeKm: coordinates.height,
        earthFixed: eciToEcf(position, gmst)
      };
    }
  }

  initMap() {
    const canvas = document.getElementById('map_canvas');
    if (!canvas || this.mapResizeObserver) {
      return;
    }
    this.mapResizeObserver = new ResizeObserver(() => {
      if (this.destroyed || !canvas.clientWidth || !canvas.clientHeight) {
        return;
      }
      const zoom = Math.max(2, Math.ceil(Math.log2(canvas.clientHeight / MAP_TILE_SIZE_PX)));
      if (this.map) {
        this.map.invalidateSize({ animate: false });
        this.map.setMinZoom(zoom);
      } else {
        this.createMap(canvas, zoom);
      }
    });
    this.mapResizeObserver.observe(canvas);
  }

  private markerPosition({ lat, lng }: LatLngLiteral): LatLngLiteral {
    // Web Mercator tiles end near 85 degrees. Keep the icon inside the tile edge.
    return { lat: Math.max(-MERCATOR_MARKER_LIMIT, Math.min(MERCATOR_MARKER_LIMIT, lat)), lng };
  }

  private createMap(canvas: HTMLElement, zoom: number) {
    this.map = map(canvas, { center: [0, 0], zoom, minZoom: zoom, worldCopyJump: true });
    tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(this.map);
    this.map.on('click', ({ latlng }) => this.zone.run(() => {
      if (this.pickingLocation) {
        this.pickingLocation = false;
        this.setObserver(latlng.wrap(), 'custom');
      }
      this.footprintVisible = false;
      this.showAllFootprints = false;
      this.updateFootprints();
      this.changeDetector.markForCheck();
    }));
    this.loadFreshSatelliteCache();
    this.changeDetector.markForCheck();
  }

  setNetwork(network: SatelliteNetwork) {
    if (network === this.network || this.loadingSatellites) {
      return;
    }
    this.clearTrackedSatellites();
    this.loadedOrbits = [];
    this.network = network;
    this.selected = undefined;
    this.showSatellite = false;
    this.showAllFootprints = false;
    this.footprintVisible = false;
    this.visible = [];
    this.blocked = [];
    this.forecast = [];
    this.mountForecast = [];
    this.loadFreshSatelliteCache();
  }

  private loadFreshSatelliteCache() {
    const cached = this.satDataProvider.getFreshCachedData(this.network);
    if (cached !== undefined) {
      void this.loadSatellites(cached);
    }
  }

  private parseOrbits(data: string): SatelliteOrbit[] {
    if (this.network === 'inmarsat') {
      return parseInmarsatCsv(data).map(record => ({ name: record.OBJECT_NAME, orbit: json2satrec(record) }));
    }
    const orbits: SatelliteOrbit[] = [];
    const lines = data.trim().split(/\r?\n/);
    for (let index = 0; index + 2 < lines.length; index += 3) {
      const [name, line1, line2] = lines.slice(index, index + 3);
      if (line1.startsWith('1 ') && line2.startsWith('2 ')) {
        orbits.push({ name: name.trim(), orbit: twoline2satrec(line1, line2) });
      }
    }
    return orbits;
  }

  async loadSatellites(cachedData?: string) {
    if (!this.map || this.loadingSatellites) {
      return;
    }

    this.loadingSatellites = true;
    let loading: HTMLIonLoadingElement;
    try {
      let data = cachedData;
      if (data === undefined) {
        loading = await this.loadingCtrl.create({ message: 'Loading satellites…' });
        await loading.present();

        const request = this.plt.is('cordova') && this.plt.is('android')
          ? this.satDataProvider.getDataNative(this.network)
          : this.satDataProvider.getData(this.network);
        data = await firstValueFrom(request);
      }
      if (this.destroyed) {
        return;
      }

      const orbits = this.parseOrbits(data);
      if (!orbits.length) {
        await this.showToast('No satellite positions were available.');
        return;
      }
      this.loadedOrbits = orbits;
      this.renderSatellites();
      if (!this.tracked.length && !this.flightTrack) {
        await this.showToast('No satellite positions were available.');
      }
    } catch (error) {
      console.error('Unable to load satellite markers', error);
      await this.showToast('Unable to load satellite markers.');
    } finally {
      this.loadingSatellites = false;
      if (loading) {
        await loading.dismiss();
      }
    }
  }

  private renderSatellites() {
    const previousSelection = this.selected;
    const time = new Date(this.flightTrack ? this.flightTime : Date.now());
    const gmst = gstime(time);
    const satellites: SatelliteDetails[] = [];
    for (const { name, orbit } of this.loadedOrbits) {
      const position = this.getPosition(orbit, time, gmst);
      if (position) {
        satellites.push({ name: name.trim(), orbit, position });
      }
    }

    const satelliteIcon = icon({
      iconUrl: 'assets/icon/satellite-512.png',
      iconSize: [28, 28],
      className: 'tracker-satellite-marker'
    });
    this.clearTrackedSatellites();

    this.tracked = satellites.map(details => {
      const satelliteMarker = marker(this.markerPosition(details.position.center), {
        icon: satelliteIcon,
        alt: details.name,
        title: details.name
      }).addTo(this.map);
      const entry = { ...details, marker: satelliteMarker };
      const onMarkerClick = () => this.zone.run(() => {
        this.selectSatellite(entry);
      });
      satelliteMarker.on('click', onMarkerClick);
      this.markerClicks.add(() => satelliteMarker.off('click', onMarkerClick));
      return entry;
    });
    const selected = this.tracked.find(entry => entry.orbit === previousSelection?.orbit);
    if (selected) {
      this.selected = selected;
    } else if (this.tracked.length && (!previousSelection || !this.flightTrack)) {
      this.selectSatellite(this.tracked[0]);
    } else {
      this.selected = undefined;
      this.showSatellite = false;
    }
    this.updateFootprints();
    this.refreshVisibility();
    this.refreshForecast();
    if (!this.flightTrack) {
      this.markerTimer = window.setInterval(() => this.updateMarkers(), 1000);
    }
    this.changeDetector.markForCheck();
  }

  private clearTrackedSatellites() {
    window.clearInterval(this.markerTimer);
    this.markerClicks.unsubscribe();
    this.markerClicks = new Subscription();
    for (const { marker } of this.tracked) {
      marker.remove();
    }
    for (const circle of this.footprints.values()) {
      circle.remove();
    }
    this.footprints.clear();
    this.tracked = [];
  }

  private updateMarkers(time = new Date(), forceForecast = false) {
    const gmst = gstime(time);
    const displayed = this.flightTrack && this.tracked.length !== this.loadedOrbits.length
      ? new Set(this.tracked.map(({ orbit }) => orbit)) : undefined;
    if (displayed && this.loadedOrbits.some(({ orbit }) => !displayed.has(orbit) && this.getPosition(orbit, time, gmst))) {
      this.renderSatellites();
      return;
    }
    for (const entry of this.tracked) {
      const position = this.getPosition(entry.orbit, time, gmst);
      if (position) {
        entry.position = position;
        entry.marker.setLatLng(this.markerPosition(position.center));
      } else if (this.flightTrack) {
        this.renderSatellites();
        return;
      }
    }
    this.updateFootprints();
    this.refreshVisibility();
    this.changeDetector.markForCheck();
    if (this.observer && (forceForecast || Math.floor(time.getTime() / 60000) !== this.forecastMinute)) {
      this.refreshForecast();
    }
  }

  selectSatellite(details: SatelliteDetails) {
    this.selected = details;
    this.footprintVisible = true;
    this.showSatellite = true;
    this.changeDetector.markForCheck();
    this.updateFootprints();
  }

  private forecastMinute = -1;

  async useLocation() {
    this.showLocation = true;
    if (this.locating) {
      return;
    }
    this.pickingLocation = false;
    this.locating = true;
    this.locationError = '';
    try {
      const latLng = await new Promise<LatLngLiteral>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(
          ({ coords }) => resolve({ lat: coords.latitude, lng: coords.longitude }),
          reject,
          { timeout: 15000 }
        );
      });
      if (this.destroyed) {
        return;
      }
      if (this.flightTrack) {
        return;
      }
      this.setObserver(latLng, 'device');
      const canvas = document.getElementById('map_canvas');
      const worldHeight = MAP_TILE_SIZE_PX * 2 ** this.map.getZoom();
      if (canvas && Number.isFinite(worldHeight)) {
        // Limit panning so the viewport stays within the vertical tile range.
        const centerFraction = Math.max(0, 1 - canvas.clientHeight / worldHeight);
        const limit = Math.atan(Math.sinh(Math.PI * centerFraction)) / RADIANS_PER_DEGREE;
        this.map.panTo({ lat: Math.max(-limit, Math.min(limit, latLng.lat)), lng: latLng.lng }, { animate: false });
      }
    } catch {
      this.locationError = 'Location unavailable. Check your location permissions and try again.';
    } finally {
      this.locating = false;
      this.changeDetector.markForCheck();
    }
  }

  toggleLocationPanel() {
    this.showLocation = !this.showLocation;
    if (!this.showLocation) {
      this.pickingLocation = false;
    }
  }

  toggleLocationPicker() {
    this.pickingLocation = !this.pickingLocation;
    this.locationError = '';
  }

  private setObserver(position: LatLngLiteral, source: 'device' | 'custom') {
    this.observer = {
      latitude: position.lat * RADIANS_PER_DEGREE,
      longitude: position.lng * RADIANS_PER_DEGREE,
      height: this.observerHeightKm
    };
    this.locationSource = source;
    this.changeDetector.markForCheck();

    if (this.locationMarker) {
      this.locationMarker.setLatLng(position);
    } else {
      this.locationMarker = marker(position, {
        icon: icon({ iconUrl: 'assets/icon/observer-location.png', iconSize: [22, 22] }),
        zIndexOffset: 1000,
        interactive: false,
        keyboard: false
      }).addTo(this.map);
    }

    this.refreshVisibility();
    this.refreshForecast();
  }

  get observerLatitude() {
    return this.observer.latitude / RADIANS_PER_DEGREE;
  }

  get observerLongitude() {
    return this.observer.longitude / RADIANS_PER_DEGREE;
  }

  get epoch() {
    return (this.selected.orbit.jdsatepoch - 2440587.5) * 86400000;
  }

  get selectedLook() {
    return this.observer && this.selected ? this.getLook(this.selected.position) : undefined;
  }

  toggleAircraftMode() {
    this.manualAircraftMode = !this.manualAircraftMode;
    this.refreshAircraft();
  }

  setAircraftControl(key: keyof HomePage['aircraft'], value: number) {
    const control = this.aircraftControls.find(item => item.key === key);
    if (Number.isFinite(value)) {
      this.aircraft[key] = Math.min(control.max, Math.max(control.min, value));
      this.refreshAircraft();
    }
  }

  setMount(index: number) {
    this.clearAntennaResults();
    this.mountIndex = index;
    this.redrawAirframe();
    this.refreshVisibility();
    this.refreshForecast();
  }

  private get observerHeightKm() {
    return this.manualAircraftMode ? this.aircraft.altitudeFeet * KILOMETERS_PER_FOOT : 0;
  }

  private refreshAircraft() {
    this.clearAntennaResults();
    if (this.manualObserver) {
      this.manualObserver = { ...this.manualObserver, height: this.observerHeightKm };
    }
    this.refreshVisibility();
    this.refreshForecast();
  }

  private aircraftDirection(azimuth: number, elevation: number, attitude = this.flightPosition ?? this.aircraft) {
    const { heading, pitch, roll } = attitude;
    return bodyDirection(azimuth, elevation, heading, pitch, roll);
  }

  setElevation(value: number) {
    this.clearAntennaResults();
    this.minimumElevation = value;
    this.updateFootprints();
    this.refreshVisibility();
    this.refreshForecast();
  }

  private getLook(position: SatellitePosition, observer = this.observer) {
    const referenceMHz = this.network === 'iridium' ? IRIDIUM_CENTER_FREQUENCY_MHZ : INMARSAT_DOWNLINK_REFERENCE_MHZ;
    const look = ecfToLookAngles(observer, position.earthFixed);
    return {
      elevation: look.elevation / RADIANS_PER_DEGREE,
      azimuth: look.azimuth / RADIANS_PER_DEGREE,
      range: look.rangeSat,
      pathLossDb: look.elevation >= 0 && look.rangeSat > 0
        ? 32.44 + 20 * Math.log10(referenceMHz) + 20 * Math.log10(look.rangeSat)
        : null
    };
  }

  private refreshVisibility() {
    if (!this.observer) {
      return;
    }
    this.blocked = [];
    this.visible = this.tracked.flatMap(({ name, position }) => {
      const { elevation, azimuth, pathLossDb } = this.getLook(position);
      if (!(elevation >= this.minimumElevation)) {
        return [];
      }
      const radius = (90 - elevation) / 90 * 50;
      const angle = azimuth * RADIANS_PER_DEGREE;
      const satellite = {
        name, elevation, azimuth, pathLossDb,
        x: 50 + radius * Math.sin(angle),
        y: 50 - radius * Math.cos(angle)
      };
      if (this.aircraftMode && isBlocked(mounts[this.mountIndex].position, this.aircraftDirection(azimuth, elevation))) {
        this.blocked.push(satellite);
        return [];
      }
      return [satellite];
    }).sort((a, b) => b.elevation - a.elevation);
  }

  private refreshForecast() {
    const orbits = this.flightTrack ? this.loadedOrbits : this.tracked;
    if (!this.observer || !orbits.length) {
      this.forecast = [];
      this.mountForecast = [];
      return;
    }
    const now = this.flightTrack ? this.flightTime : Date.now();
    const duration = this.flightTrack ? Math.min(60, (this.flightTrack.end - now) / 60000) : 60;
    this.forecastMinute = Math.floor(now / 60000);
    const mountSamples = mounts.map(() => [] as number[]);
    this.forecast = Array.from({ length: Math.ceil(duration / 5) + 1 }, (_, index) => {
      const minute = Math.min(index * 5, duration);
      const time = new Date(now + minute * 60000);
      const gmst = gstime(time);
      const flightPosition = this.flightTrack?.positionAt(time.getTime());
      const observer = flightPosition ? this.flightObserver(flightPosition) : this.observer;
      const eligible = orbits.flatMap(({ orbit }) => {
        const position = this.getPosition(orbit, time, gmst);
        if (!position) {
          return [];
        }
        const look = this.getLook(position, observer);
        return look.elevation >= this.minimumElevation ? [look] : [];
      });
      if (!this.aircraftMode) {
        return { minute, count: eligible.length };
      }
      const directions = eligible.map(({ azimuth, elevation }) => this.aircraftDirection(azimuth, elevation, flightPosition));
      const counts = mounts.map(({ position }, mount) => {
        const count = directions.filter(direction => !isBlocked(position, direction)).length;
        mountSamples[mount].push(count);
        return count;
      });
      return { minute, count: counts[this.mountIndex] };
    });
    this.forecastMax = Math.max(1, ...this.forecast.map(({ count }) => count));
    this.mountForecast = this.aircraftMode ? mountSamples.map(samples => ({
      minimum: Math.min(...samples),
      average: samples.reduce((sum, value) => sum + value, 0) / samples.length
    })) : [];
  }

  footprintRadiusKm(altitudeKm: number): number {
    if (!Number.isFinite(altitudeKm) || altitudeKm <= 0) {
      return 0;
    }
    const elevation = this.minimumElevation * RADIANS_PER_DEGREE;
    const ratio = EARTH_RADIUS_KM / (EARTH_RADIUS_KM + altitudeKm);
    return EARTH_RADIUS_KM * (Math.acos(ratio * Math.cos(elevation)) - elevation);
  }

  toggleAllFootprints() {
    this.showAllFootprints = !this.showAllFootprints;
    this.updateFootprints();
  }

  private updateFootprints() {
    for (const entry of this.tracked) {
      const circle = this.footprints.get(entry.orbit);
      const showFootprint = this.showAllFootprints || (this.footprintVisible && entry === this.selected);
      const radius = showFootprint ? this.footprintRadiusKm(entry.position.altitudeKm) * 1000 : 0;
      if (!radius) {
        if (circle) {
          circle.remove();
          this.footprints.delete(entry.orbit);
        }
        continue;
      }

      const { center } = entry.position;
      if (circle) {
        circle.setLatLng(center);
        if (circle.getRadius() !== radius) {
          circle.setRadius(radius);
        }
      } else {
        this.footprints.set(entry.orbit, createCircle(center, {
          radius,
          color: '#091958',
          opacity: 0.32,
          weight: 2,
          fillColor: '#2a3366',
          fillOpacity: 0.05,
          interactive: false
        }).addTo(this.map));
      }
    }
  }

  async showToast(message: string) {
    let toast = await this.toastCtrl.create({
      message: message,
      duration: 2000,
      position: 'middle'
    });

    toast.present();
  }
}
