import type { Vec3 } from "./math";
import {
  normalizeParameterKeys,
  type VfxEffectParameterKey,
} from "./effectParameters";
import {
  clampNumber,
  isRecord,
  normalizeVec3,
  numberOr,
} from "./particleModuleSettingUtils";

export const PARTICLE_RIBBON_SEGMENT_LIMIT = 1024;
const RIBBON_EXTENT_LIMIT = 100000;

/** A strip along a curve through given points, for object emitters. */
export interface ParticleRibbonSettings {
  path: { points: Vec3[]; closed: boolean };
  /** Pieces along the whole strip. */
  segments: number;
  width: number;
  /** Multiplies the width, over 0 to 1 along the strip. */
  widthCurve?: VfxEffectParameterKey[];
  /** Turns the strip toward the camera; otherwise it keeps its own twist. */
  faceCamera: boolean;
}

export function createDefaultParticleRibbon(): ParticleRibbonSettings {
  return {
    path: {
      points: [
        [-1, 0, 0],
        [0, 0.5, 0],
        [1, 0, 0],
      ],
      closed: false,
    },
    segments: 32,
    width: 0.2,
    faceCamera: true,
  };
}

export function normalizeParticleRibbon(
  value: unknown,
): ParticleRibbonSettings | undefined {
  if (!isRecord(value)) return undefined;
  const fallback = createDefaultParticleRibbon();
  const path = isRecord(value.path) ? value.path : {};
  const widthCurve = normalizeParameterKeys(value.widthCurve);
  return {
    path: {
      points: Array.isArray(path.points)
        ? path.points
            .filter(Array.isArray)
            .map((point) =>
              normalizeVec3(
                point,
                [0, 0, 0],
                -RIBBON_EXTENT_LIMIT,
                RIBBON_EXTENT_LIMIT,
              ),
            )
        : fallback.path.points,
      closed: path.closed === true,
    },
    segments: Math.round(
      clampNumber(
        numberOr(value.segments, fallback.segments),
        1,
        PARTICLE_RIBBON_SEGMENT_LIMIT,
      ),
    ),
    width: clampNumber(
      numberOr(value.width, fallback.width),
      0,
      RIBBON_EXTENT_LIMIT,
    ),
    ...(widthCurve.length ? { widthCurve } : {}),
    faceCamera: value.faceCamera !== false,
  };
}
