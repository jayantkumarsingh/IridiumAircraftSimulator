import { bodyDirection, isBlocked, mounts } from './airframe';

export interface Antenna {
  gainDbi: number;
  beamwidth: number;
  azimuth: number;
  elevation: number;
  cableLossDb: number;
  mount: number;
}

export interface AntennaLink {
  satellite: string;
  powerDbm: number;
  marginDb: number;
}

export function validAntenna(antenna: Antenna): boolean {
  return Object.values(antenna).every(Number.isFinite)
    && antenna.beamwidth > 0 && antenna.beamwidth <= 360
    && antenna.azimuth >= 0 && antenna.azimuth <= 360
    && Math.abs(antenna.elevation) <= 90 && antenna.cableLossDb >= 0
    && !!mounts[antenna.mount];
}

export function antennaPower(
  antenna: Antenna,
  direction: ReturnType<typeof bodyDirection>,
  eirpDbm: number,
  pathLossDb: number
): number | null {
  if (isBlocked(mounts[antenna.mount].position, direction)) {
    return null;
  }
  const axis = bodyDirection(antenna.azimuth, antenna.elevation, 0, 0, 0);
  const dot = axis.reduce((sum, component, index) => sum + component * direction[index], 0);
  const angle = Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
  // The entered beamwidth is the full width between the two half-power points.
  const patternLossDb = Math.min(30, 12 * (angle / antenna.beamwidth) ** 2);
  return eirpDbm - pathLossDb + antenna.gainDbi - patternLossDb - antenna.cableLossDb;
}
