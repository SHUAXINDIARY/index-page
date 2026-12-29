import type { ReactElement } from 'react';
import type { MapMarkerType } from './canvasTypes';
import { MAP_MARKER_GLYPHS, MAP_MARKER_GLYPH_SIZE } from './worldMapMarkerGlyphs';

/** 图例图标的类别 */
interface WorldMapLegendIconProps {
  /** 决定 SVG 图形和主题配色 */
  type: MapMarkerType;
}

const glyphCenter = MAP_MARKER_GLYPH_SIZE / 2;
const glyphViewBox = `0 0 ${MAP_MARKER_GLYPH_SIZE} ${MAP_MARKER_GLYPH_SIZE}`;

export const WorldMapLegendIcon = ({ type }: WorldMapLegendIconProps): ReactElement => {
  const { paths, rotation } = MAP_MARKER_GLYPHS[type] ?? MAP_MARKER_GLYPHS.travel;
  const transform = rotation === undefined
    ? undefined
    : `rotate(${rotation} ${glyphCenter} ${glyphCenter})`;

  return (
    <span aria-hidden="true" className="world-map-legend-icon" data-marker-type={type}>
      <svg viewBox={glyphViewBox} focusable="false">
        <g transform={transform} strokeLinecap="round" strokeLinejoin="round">
          {paths.map(({ d, fillOpacity, strokeWidth }) => (
            <path
              key={d + (strokeWidth ?? '')}
              d={d}
              fill={strokeWidth === undefined ? 'currentColor' : 'none'}
              fillOpacity={fillOpacity}
              stroke={strokeWidth === undefined ? undefined : 'currentColor'}
              strokeWidth={strokeWidth}
            />
          ))}
        </g>
      </svg>
    </span>
  );
};
