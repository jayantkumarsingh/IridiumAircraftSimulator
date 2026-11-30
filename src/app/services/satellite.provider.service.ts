import { HttpClient } from '@angular/common/http';
import { DOCUMENT, inject, Injectable } from '@angular/core';
import { catchError, defer, forkJoin, map, Observable, of } from 'rxjs';
import { HttpNativeService } from './http-native.service';
import { mergeInmarsatCsv, parseInmarsatCsv } from './gp-csv';

export type SatelliteNetwork = 'iridium' | 'inmarsat';

interface CachedData {
  tle?: string;
  csv?: string;
  fetchedAt: number;
}

@Injectable({ providedIn: 'root' })
export class SatelliteProviderService {
  private readonly document = inject(DOCUMENT);
  private readonly url = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=iridium-NEXT&FORMAT=tle';
  private readonly inmarsatUrls = [
    'https://celestrak.org/NORAD/elements/gp.php?NAME=INMARSAT&FORMAT=CSV',
    'https://celestrak.org/NORAD/elements/gp.php?CATNR=39215&FORMAT=CSV'
  ];
  private readonly maxCacheAgeMs = 6 * 60 * 60 * 1000;

  constructor(private http: HttpClient, private nativeHttp: HttpNativeService) {}

  getData(network: SatelliteNetwork = 'iridium') {
    const meta = network === 'iridium' ? 'tle-cache' : 'inmarsat-gp-cache';
    const sharedFile = this.document.querySelector<HTMLMetaElement>('meta[name="' + meta + '"]')?.content;
    const request = sharedFile
      ? this.http.get<CachedData>(new URL(sharedFile, this.document.baseURI).href)
      : this.download(network, url => this.http.get(url, { responseType: 'text' }));
    return this.load(network, request);
  }

  getDataNative(network: SatelliteNetwork = 'iridium') {
    return this.load(network, this.download(network, url => this.nativeHttp.get(url)));
  }

  getFreshCachedData(network: SatelliteNetwork = 'iridium'): string | undefined {
    const cached = this.readCache(network);
    return cached && Date.now() - cached.fetchedAt < this.maxCacheAgeMs ? this.readData(network, cached) : undefined;
  }

  private download(network: SatelliteNetwork, getText: (url: string) => Observable<string>): Observable<CachedData> {
    if (network === 'iridium') {
      return getText(this.url).pipe(map(tle => ({ tle, fetchedAt: Date.now() })));
    }
    return defer(() => forkJoin(this.inmarsatUrls.map(getText))).pipe(
      map(([inmarsat, alphasat]) => ({ csv: mergeInmarsatCsv(inmarsat, alphasat), fetchedAt: Date.now() }))
    );
  }

  private cacheKey(network: SatelliteNetwork): string {
    return network === 'iridium' ? 'iridium-next-tle' : 'inmarsat-l-gp';
  }

  private load(network: SatelliteNetwork, request: Observable<CachedData>): Observable<string> {
    return defer(() => {
      const cached = this.readCache(network);
      const cachedData = this.readData(network, cached);
      if (cachedData && cached && Date.now() - cached.fetchedAt < this.maxCacheAgeMs) {
        return of(cachedData);
      }
      return request.pipe(
        map(entry => {
          const data = this.readData(network, entry);
          if (!data) {
            throw new Error('The satellite feed did not return valid orbital data.');
          }
          if (cachedData && cached && cached.fetchedAt > entry.fetchedAt) {
            return cachedData;
          }
          try {
            localStorage.setItem(this.cacheKey(network), JSON.stringify(entry));
          } catch {
            // The download still works when local storage is unavailable.
          }
          return data;
        }),
        catchError(error => {
          if (cachedData) {
            return of(cachedData);
          }
          throw error;
        })
      );
    });
  }

  private readCache(network: SatelliteNetwork): CachedData | undefined {
    try {
      return JSON.parse(localStorage.getItem(this.cacheKey(network)) ?? 'null') ?? undefined;
    } catch {
      return undefined;
    }
  }

  private readData(network: SatelliteNetwork, entry?: CachedData): string | undefined {
    if (!entry || !Number.isFinite(entry.fetchedAt) || entry.fetchedAt > Date.now()) {
      return undefined;
    }
    if (network === 'iridium') {
      return typeof entry.tle === 'string' && this.hasTle(entry.tle) ? entry.tle : undefined;
    }
    return typeof entry.csv === 'string' && parseInmarsatCsv(entry.csv).length ? entry.csv : undefined;
  }

  private hasTle(tle: string): boolean {
    const lines = tle.trim().split(/\r?\n/);
    return lines.some((line, index) =>
      index % 3 === 1 && line.startsWith('1 ') && lines[index + 1]?.startsWith('2 ')
    );
  }
}
