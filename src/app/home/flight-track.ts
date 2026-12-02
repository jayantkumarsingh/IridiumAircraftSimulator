const kml = 'http://www.opengis.net/kml/2.2';
const gx = 'http://www.google.com/kml/ext/2.2';
const radians = Math.PI / 180;

export interface FlightPosition {
  lat: number;
  lng: number;
  altitudeMeters: number;
  heading: number;
  pitch: number;
  roll: number;
}

export interface FlightSample extends FlightPosition {
  timestamp: number;
}

const wrap = (degrees: number) => ((degrees % 360) + 540) % 360 - 180;

function bearing(from: FlightPosition, to: FlightPosition): number {
  const lat1 = from.lat * radians;
  const lat2 = to.lat * radians;
  const delta = (to.lng - from.lng) * radians;
  const y = Math.sin(delta) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(delta);
  return (Math.atan2(y, x) / radians + 360) % 360;
}

export class FlightTrack {
  readonly start: number;
  readonly end: number;

  constructor(readonly samples: FlightSample[], readonly estimatedAttitude: boolean) {
    this.start = samples[0].timestamp;
    this.end = samples[samples.length - 1].timestamp;
  }

  positionAt(timestamp: number): FlightPosition {
    let low = 0;
    let high = this.samples.length - 1;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (this.samples[middle].timestamp <= timestamp) {
        low = middle;
      } else {
        high = middle;
      }
    }
    const from = this.samples[low];
    const to = this.samples[high];
    const fraction = Math.max(0, Math.min(1, (timestamp - from.timestamp) / (to.timestamp - from.timestamp)));
    const interpolate = (a: number, b: number) => a + (b - a) * fraction;
    const angle = (a: number, b: number) => wrap(a + wrap(b - a) * fraction);
    return {
      lat: interpolate(from.lat, to.lat),
      lng: angle(from.lng, to.lng),
      altitudeMeters: interpolate(from.altitudeMeters, to.altitudeMeters),
      heading: (angle(from.heading, to.heading) + 360) % 360,
      pitch: interpolate(from.pitch, to.pitch),
      roll: angle(from.roll, to.roll)
    };
  }
}

export function parseFlightTrack(xml: string): FlightTrack {
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.getElementsByTagName('parsererror').length || document.documentElement.localName !== 'kml') {
    throw new Error('Choose a valid KML file.');
  }
  const tracks = document.getElementsByTagNameNS(gx, 'Track');
  if (tracks.length !== 1) {
    throw new Error('Replay requires a single timestamped KML track (gx:Track).');
  }

  const track = tracks[0];
  const fields = (namespace: string, name: string) => Array.from(track.children)
    .filter(element => element.namespaceURI === namespace && element.localName === name)
    .map(element => element.textContent.trim());
  if (fields(kml, 'altitudeMode')[0] !== 'absolute') {
    throw new Error('The flight track must use absolute altitude in meters above sea level.');
  }

  const times = fields(kml, 'when');
  const coordinates = fields(gx, 'coord');
  const angles = fields(gx, 'angles');
  if (times.length < 2 || times.length !== coordinates.length || (angles.length && angles.length !== times.length)) {
    throw new Error('The track must pair each position with a timestamp and include at least two samples.');
  }
  const numbers = (value: string) => value ? value.split(/\s+/).map(Number) : [];
  const samples: FlightSample[] = [];
  const missingAttitude: number[] = [];
  for (const [index, value] of times.entries()) {
    const timestamp = /T.*(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? Date.parse(value) : NaN;
    const coordinate = numbers(coordinates[index]);
    const [lng, lat, altitudeMeters] = coordinate;
    if (!Number.isFinite(timestamp) || timestamp <= (samples.at(-1)?.timestamp ?? -Infinity) ||
        coordinate.length !== 3 || !coordinate.every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw new Error('Track samples need valid positions and strictly increasing timestamps with a time zone.');
    }
    const orientation = numbers(angles[index]);
    if (orientation.length !== 3 || !orientation.every(Number.isFinite)) {
      missingAttitude.push(index);
    }
    const [heading, pitch, roll] = orientation;
    samples.push({ timestamp, lat, lng, altitudeMeters, heading, pitch, roll });
  }
  for (const index of missingAttitude) {
    const from = samples[Math.min(index, samples.length - 2)];
    const to = samples[Math.min(index + 1, samples.length - 1)];
    Object.assign(samples[index], { heading: bearing(from, to), pitch: 0, roll: 0 });
  }
  return new FlightTrack(samples, missingAttitude.length > 0);
}
