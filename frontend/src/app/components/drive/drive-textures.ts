import {
  GROUND_TEXTURE, ROAD_SURFACE, grassFieldImage, grassTuftImage, groundLight,
  roadGrainImage, sandFieldImage, scrubFieldImage, sunFromLook, timeOfDayLook,
  tintGroundImage, waterPatternImage, type RgbaImage, type TimeOfDay,
} from '../../services/city-drive.util';

export function streetTextures(hour: TimeOfDay): [string, RgbaImage][] {
  const night = hour === 'night';
  const tint = groundLight(hour);
  const sun = sunFromLook(timeOfDayLook(hour));
  const images: [string, RgbaImage][] = [
    [ROAD_SURFACE.asphalt.image, roadGrainImage('asphalt', hour)],
    [ROAD_SURFACE.concrete.image, roadGrainImage('concrete', hour)],
    [GROUND_TEXTURE.grass, tintGroundImage(grassFieldImage(night), tint)],
    [GROUND_TEXTURE.tufts, tintGroundImage(grassTuftImage(night), tint)],
    [GROUND_TEXTURE.sand, tintGroundImage(sandFieldImage(night), tint)],
    [GROUND_TEXTURE.scrub, tintGroundImage(scrubFieldImage(night), tint)],
  ];
  GROUND_TEXTURE.water.forEach((id, index) =>
    images.push([id, tintGroundImage(waterPatternImage(index, night, sun), tint)]));
  return images;
}
