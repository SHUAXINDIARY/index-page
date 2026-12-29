import type { CanvasWorldMapMarker, MapMarkerType, WorldMapRoute } from './canvasTypes';
import { MAP_MARKER_GLYPHS, MAP_MARKER_GLYPH_SIZE } from './worldMapMarkerGlyphs';
import { resolveWorldMapCssColor } from './worldMapSvgPalette';

/** 地图内部坐标系宽度，与 map.svg viewBox 一致 */
export const WORLD_MAP_WIDTH = 1200;

/** 地图内部坐标系高度，与 map.svg viewBox 一致 */
export const WORLD_MAP_HEIGHT = 650;

/** 地图绘图区内边距（经度方向） */
export const WORLD_MAP_MARGIN_X = 42;

/** 地图绘图区内边距（纬度方向） */
export const WORLD_MAP_MARGIN_Y = 42;

/** 可绘制经度范围对应的像素宽度 */
export const WORLD_MAP_CONTENT_WIDTH = WORLD_MAP_WIDTH - WORLD_MAP_MARGIN_X * 2;

/** 可绘制纬度范围对应的像素高度 */
export const WORLD_MAP_CONTENT_HEIGHT = WORLD_MAP_HEIGHT - WORLD_MAP_MARGIN_Y * 2;

/** 视口最小缩放倍数 */
export const MIN_MAP_SCALE = 1;

/** 视口最大缩放倍数 */
export const MAX_MAP_SCALE = 5;

/** 滚轮缩放步进倍率 */
export const MAP_ZOOM_STEP = 1.18;

/** 标记底座在屏幕上的边长 */
const MARKER_SIZE_PX = 18;

/** 高亮标记外侧的细环半径 */
const ACTIVE_MARKER_HALO_RADIUS = 13;

/** SVG 轮廓仅需解析一次，可在拖动和主题切换时重复绘制 */
const markerPathCache = new Map<string, Path2D>();

/** 指针命中检测半径 */
export const MARKER_HIT_RADIUS_PX = 14;

/** 基础超采样系数 */
export const BASE_SUPERSAMPLE_FACTOR = 1.25;

/** 随缩放叠加的超采样上限 */
export const MAX_ZOOM_SUPERSAMPLE_BOOST = 2;

/** 单帧画布像素面积上限 */
export const MAX_CANVAS_PIXEL_AREA = 6_000_000;

/** 拖拽期画布像素面积上限 */
export const MAX_INTERACTION_CANVAS_PIXEL_AREA = 1_800_000;

/** 拖拽期 DPR 上限 */
export const MAX_INTERACTION_DEVICE_PIXEL_RATIO = 1.5;

/** 经纬度投影结果 */
export interface MarkerPosition {
  /** 投影 X */
  left: number;
  /** 投影 Y */
  top: number;
}

/** 视口平移与缩放 */
export interface ViewportTransform {
  /** 缩放倍数 */
  scale: number;
  /** 平移 X */
  x: number;
  /** 平移 Y */
  y: number;
}

/** 单个类别的标记配色 */
interface MapMarkerPalette {
  /** 默认图标颜色 */
  fill: string;
  /** 底座细边颜色 */
  rim: string;
  /** 高亮时的图标颜色 */
  activeFill: string;
  /** 高亮时的底座细边颜色 */
  activeRim: string;
}

/** 从 CSS 变量解析的画布配色 */
export interface MapCanvasPalette {
  /** 国际航线描边 */
  routeStrokeInternational: string;
  /** 国内航线描边 */
  routeStrokeDomestic: string;
  /** 标记图标底座背景 */
  markerSurface: string;
  /** 标记点轮廓阴影 */
  markerShadow: string;
  /** 按类别索引的标记配色 */
  markers: Record<MapMarkerType, MapMarkerPalette>;
}

/** 画布尺寸与像素比 */
export interface MapCanvasRenderMetrics {
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
  pixelRatio: number;
}

/**
 * 将数值限制在闭区间内
 */
export const clampNumber = (value: number, minValue: number, maxValue: number): number => {
  return Math.min(Math.max(value, minValue), maxValue);
};

/**
 * 收束视口位移，避免放大后拖出可视区域
 */
export const constrainViewportTransform = (
  viewportTransform: ViewportTransform,
  containerWidth: number,
  containerHeight: number,
): ViewportTransform => {
  if (viewportTransform.scale <= MIN_MAP_SCALE) {
    return { scale: MIN_MAP_SCALE, x: 0, y: 0 };
  }

  return {
    scale: viewportTransform.scale,
    x: clampNumber(viewportTransform.x, containerWidth * (1 - viewportTransform.scale), 0),
    y: clampNumber(viewportTransform.y, containerHeight * (1 - viewportTransform.scale), 0),
  };
};

/**
 * 经纬度换算为地图内部坐标
 */
export const projectMapCoordinate = (coordinate: { lat: number; lng: number }): MarkerPosition => {
  return {
    left: WORLD_MAP_MARGIN_X + ((coordinate.lng + 180) / 360) * WORLD_MAP_CONTENT_WIDTH,
    top: WORLD_MAP_MARGIN_Y + ((90 - coordinate.lat) / 180) * WORLD_MAP_CONTENT_HEIGHT,
  };
};

/**
 * 计算画布超采样指标
 */
export const getMapCanvasRenderMetrics = (
  cssWidth: number,
  cssHeight: number,
  viewportScale: number,
  devicePixelRatio: number,
): MapCanvasRenderMetrics => {
  const zoomBoost = clampNumber(
    BASE_SUPERSAMPLE_FACTOR + (viewportScale - MIN_MAP_SCALE) * 0.35,
    BASE_SUPERSAMPLE_FACTOR,
    BASE_SUPERSAMPLE_FACTOR * MAX_ZOOM_SUPERSAMPLE_BOOST,
  );
  let pixelRatio = devicePixelRatio * zoomBoost;
  let pixelWidth = Math.max(1, Math.floor(cssWidth * pixelRatio));
  let pixelHeight = Math.max(1, Math.floor(cssHeight * pixelRatio));

  if (pixelWidth * pixelHeight > MAX_CANVAS_PIXEL_AREA) {
    const areaScale = Math.sqrt(MAX_CANVAS_PIXEL_AREA / (pixelWidth * pixelHeight));
    pixelWidth = Math.max(1, Math.floor(pixelWidth * areaScale));
    pixelHeight = Math.max(1, Math.floor(pixelHeight * areaScale));
    pixelRatio *= areaScale;
  }

  return { cssWidth, cssHeight, pixelWidth, pixelHeight, pixelRatio };
};

/**
 * 拖拽期的画布指标
 */
export const getMapCanvasInteractionMetrics = (
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
): MapCanvasRenderMetrics => {
  let pixelRatio = Math.min(devicePixelRatio, MAX_INTERACTION_DEVICE_PIXEL_RATIO);
  let pixelWidth = Math.max(1, Math.floor(cssWidth * pixelRatio));
  let pixelHeight = Math.max(1, Math.floor(cssHeight * pixelRatio));

  if (pixelWidth * pixelHeight > MAX_INTERACTION_CANVAS_PIXEL_AREA) {
    const areaScale = Math.sqrt(
      MAX_INTERACTION_CANVAS_PIXEL_AREA / (pixelWidth * pixelHeight),
    );
    pixelWidth = Math.max(1, Math.floor(pixelWidth * areaScale));
    pixelHeight = Math.max(1, Math.floor(pixelHeight * areaScale));
    pixelRatio *= areaScale;
  }

  return { cssWidth, cssHeight, pixelWidth, pixelHeight, pixelRatio };
};

/**
 * 地图坐标转屏幕 CSS 像素
 */
export const mapCoordinateToScreen = (
  mapX: number,
  mapY: number,
  viewportTransform: ViewportTransform,
  cssWidth: number,
  cssHeight: number,
): MarkerPosition => {
  const scaleX = (cssWidth / WORLD_MAP_WIDTH) * viewportTransform.scale;
  const scaleY = (cssHeight / WORLD_MAP_HEIGHT) * viewportTransform.scale;

  return {
    left: mapX * scaleX + viewportTransform.x,
    top: mapY * scaleY + viewportTransform.y,
  };
};

/**
 * 屏幕坐标反投影到地图坐标系
 */
export const screenToMapCoordinate = (
  screenX: number,
  screenY: number,
  viewportTransform: ViewportTransform,
  cssWidth: number,
  cssHeight: number,
): MarkerPosition => {
  const scaleX = (cssWidth / WORLD_MAP_WIDTH) * viewportTransform.scale;
  const scaleY = (cssHeight / WORLD_MAP_HEIGHT) * viewportTransform.scale;

  return {
    left: (screenX - viewportTransform.x) / scaleX,
    top: (screenY - viewportTransform.y) / scaleY,
  };
};

/**
 * 命中检测：查找指针附近的标记点
 */
export const hitTestMarkerAtScreen = (
  markers: CanvasWorldMapMarker[],
  screenX: number,
  screenY: number,
  viewportTransform: ViewportTransform,
  cssWidth: number,
  cssHeight: number,
): CanvasWorldMapMarker | null => {
  let closestMarker: CanvasWorldMapMarker | null = null;
  let closestDistance = MARKER_HIT_RADIUS_PX;

  markers.forEach((marker): void => {
    const markerPosition = projectMapCoordinate(marker.coordinate);
    const screenPosition = mapCoordinateToScreen(
      markerPosition.left,
      markerPosition.top,
      viewportTransform,
      cssWidth,
      cssHeight,
    );
    const distance = Math.hypot(screenX - screenPosition.left, screenY - screenPosition.top);

    if (distance <= closestDistance) {
      closestDistance = distance;
      closestMarker = marker;
    }
  });

  return closestMarker;
};

/**
 * 从容器读取地图 CSS 变量配色
 */
export const readMapCanvasPalette = (container: HTMLElement): MapCanvasPalette => {
  const styles = getComputedStyle(container);
  const resolvedColors = new Map<string, string>();

  const read = (name: string): string => {
    // 自定义属性可能仍含 color-mix()，先解析为可直接交给 Canvas 的颜色。
    const value = styles.getPropertyValue(name).trim();
    const cachedColor = resolvedColors.get(value);
    if (cachedColor !== undefined) {
      return cachedColor;
    }

    const color = resolveWorldMapCssColor(value);
    resolvedColors.set(value, color);
    return color;
  };

  const readMarkerPalette = (type: MapMarkerType): MapMarkerPalette => ({
    fill: read(`--world-map-marker-${type}-icon`),
    rim: read(`--world-map-marker-${type}-stroke`),
    activeFill: read(`--world-map-marker-${type}-fill-active`),
    activeRim: read(`--world-map-marker-${type}-stroke-active`),
  });

  return {
    routeStrokeInternational: read('--world-map-route-international'),
    routeStrokeDomestic: read('--world-map-route-domestic'),
    markerSurface: read('--color-card-solid'),
    markerShadow: read('--world-map-marker-shadow'),
    markers: {
      travel: readMarkerPalette('travel'),
      residence: readMarkerPalette('residence'),
      wish: readMarkerPalette('wish'),
      airport: readMarkerPalette('airport'),
    },
  };
};

/**
 * 绘制单段航迹弧线
 */
const paintMapRouteArc = (
  context: CanvasRenderingContext2D,
  route: WorldMapRoute,
  palette: MapCanvasPalette,
  viewportScale: number,
): void => {
  const startPosition = projectMapCoordinate(route.start);
  const endPosition = projectMapCoordinate(route.end);
  const controlPointX = (startPosition.left + endPosition.left) / 2;
  const controlPointY = Math.min(startPosition.top, endPosition.top) - 52;
  const isDomesticRoute = route.scope === 'domestic';

  context.beginPath();
  context.moveTo(startPosition.left, startPosition.top);
  context.quadraticCurveTo(controlPointX, controlPointY, endPosition.left, endPosition.top);
  context.strokeStyle = isDomesticRoute
    ? palette.routeStrokeDomestic
    : palette.routeStrokeInternational;
  context.lineWidth = (isDomesticRoute ? 1.2 : 1.45) / viewportScale;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  if (isDomesticRoute) {
    context.setLineDash([]);
  } else {
    context.setLineDash([7 / viewportScale, 9 / viewportScale]);
  }
  context.stroke();
  context.setLineDash([]);
};

/**
 * 绘制底图与航线
 */
export const paintMapBaseLayer = (
  context: CanvasRenderingContext2D,
  worldMapImage: CanvasImageSource,
  routes: WorldMapRoute[],
  palette: MapCanvasPalette,
  cssWidth: number,
  cssHeight: number,
  viewportTransform: ViewportTransform,
  options?: { omitViewportTranslate?: boolean },
): void => {
  const scaleX = cssWidth / WORLD_MAP_WIDTH;
  const scaleY = cssHeight / WORLD_MAP_HEIGHT;
  const clearWidth = options?.omitViewportTranslate
    ? cssWidth * viewportTransform.scale
    : cssWidth;
  const clearHeight = options?.omitViewportTranslate
    ? cssHeight * viewportTransform.scale
    : cssHeight;

  context.clearRect(0, 0, clearWidth, clearHeight);
  context.save();

  if (!options?.omitViewportTranslate) {
    context.translate(viewportTransform.x, viewportTransform.y);
  }

  context.scale(viewportTransform.scale * scaleX, viewportTransform.scale * scaleY);
  context.drawImage(worldMapImage, 0, 0, WORLD_MAP_WIDTH, WORLD_MAP_HEIGHT);

  const domesticRoutes = routes.filter((route): boolean => route.scope === 'domestic');
  const internationalRoutes = routes.filter(
    (route): boolean => route.scope === 'international',
  );

  domesticRoutes.forEach((route): void => {
    paintMapRouteArc(context, route, palette, viewportTransform.scale);
  });
  internationalRoutes.forEach((route): void => {
    paintMapRouteArc(context, route, palette, viewportTransform.scale);
  });

  context.restore();
};

/**
 * 将图例共用的 SVG 路径绘制到画布，保留各层填充与描边
 */
const paintMarkerGlyph = (
  context: CanvasRenderingContext2D,
  type: MapMarkerType,
  size: number,
  color: string,
): void => {
  const { paths, rotation } = MAP_MARKER_GLYPHS[type] ?? MAP_MARKER_GLYPHS.travel;
  const scale = size / MAP_MARKER_GLYPH_SIZE;
  const center = MAP_MARKER_GLYPH_SIZE / 2;

  context.scale(scale, scale);
  if (rotation !== undefined) {
    context.rotate(rotation * Math.PI / 180);
  }
  context.translate(-center, -center);
  context.fillStyle = color;
  context.strokeStyle = color;
  context.lineCap = 'round';
  context.lineJoin = 'round';

  for (const { d, fillOpacity, strokeWidth } of paths) {
    let path = markerPathCache.get(d);
    if (path === undefined) {
      path = new Path2D(d);
      markerPathCache.set(d, path);
    }

    context.globalAlpha = fillOpacity ?? 1;
    if (strokeWidth === undefined) {
      context.fill(path);
    } else {
      context.lineWidth = strokeWidth;
      context.stroke(path);
    }
  }
};

/**
 * 绘制带图标的标记底座，激活时增加定位环
 */
const paintMapMarker = (
  context: CanvasRenderingContext2D,
  position: MarkerPosition,
  type: MapMarkerType,
  palette: MapMarkerPalette,
  surface: string,
  shadow: string,
  isActive: boolean,
): void => {
  const rim = isActive ? palette.activeRim : palette.rim;
  const fill = isActive ? palette.activeFill : palette.fill;
  const size = isActive ? MARKER_SIZE_PX + 2 : MARKER_SIZE_PX;
  const halfSize = size / 2;

  context.save();
  context.translate(position.left, position.top);

  if (isActive) {
    context.beginPath();
    context.arc(0, 0, ACTIVE_MARKER_HALO_RADIUS, 0, Math.PI * 2);
    context.fillStyle = palette.fill;
    context.globalAlpha = 0.2;
    context.fill();
    context.strokeStyle = palette.fill;
    context.lineWidth = 1;
    context.globalAlpha = 0.8;
    context.stroke();
    context.globalAlpha = 1;
  }

  context.beginPath();
  context.roundRect(-halfSize, -halfSize, size, size, 5);
  context.fillStyle = surface;
  context.fill();
  context.fillStyle = fill;
  context.globalAlpha = 0.12;
  context.fill();
  context.globalAlpha = 1;
  context.strokeStyle = shadow;
  context.lineWidth = 1.5;
  context.stroke();
  context.strokeStyle = rim;
  context.lineWidth = 0.6;
  context.stroke();

  paintMarkerGlyph(context, type, size - 3, fill);
  context.restore();
};

/**
 * 在屏幕坐标下绘制标记点
 */
export const paintMapMarkers = (
  context: CanvasRenderingContext2D,
  markers: CanvasWorldMapMarker[],
  palette: MapCanvasPalette,
  activeMarkerId: string | null,
  cssWidth: number,
  cssHeight: number,
  viewportTransform: ViewportTransform,
): void => {
  const paint = (marker: CanvasWorldMapMarker, isActive: boolean): void => {
    const markerPosition = projectMapCoordinate(marker.coordinate);
    const screenPosition = mapCoordinateToScreen(
      markerPosition.left,
      markerPosition.top,
      viewportTransform,
      cssWidth,
      cssHeight,
    );
    paintMapMarker(
      context,
      screenPosition,
      marker.type,
      palette.markers[marker.type],
      palette.markerSurface,
      palette.markerShadow,
      isActive,
    );
  };

  let activeMarker: CanvasWorldMapMarker | undefined;
  for (const marker of markers) {
    if (marker.id === activeMarkerId) {
      activeMarker = marker;
    } else {
      paint(marker, false);
    }
  }

  // 高亮点最后绘制，避免在相邻地点密集时被后续标记盖住。
  if (activeMarker !== undefined) {
    paint(activeMarker, true);
  }
};

/**
 * 构建底图+航线离屏缓存
 */
export const buildMapLayerCache = (
  worldMapImage: CanvasImageSource,
  routes: WorldMapRoute[],
  palette: MapCanvasPalette,
  cssWidth: number,
  cssHeight: number,
  viewportScale: number,
): HTMLCanvasElement => {
  const cacheCanvas = document.createElement('canvas');
  const cacheCssWidth = Math.max(1, Math.ceil(cssWidth * viewportScale));
  const cacheCssHeight = Math.max(1, Math.ceil(cssHeight * viewportScale));

  cacheCanvas.width = cacheCssWidth;
  cacheCanvas.height = cacheCssHeight;

  const cacheContext = cacheCanvas.getContext('2d');

  if (cacheContext !== null) {
    cacheContext.imageSmoothingEnabled = true;
    cacheContext.imageSmoothingQuality = 'high';
    paintMapBaseLayer(
      cacheContext,
      worldMapImage,
      routes,
      palette,
      cssWidth,
      cssHeight,
      { scale: viewportScale, x: 0, y: 0 },
      { omitViewportTranslate: true },
    );
  }

  return cacheCanvas;
};

/**
 * 从离屏缓存 blit 当前视口
 */
export const blitMapLayerCache = (
  context: CanvasRenderingContext2D,
  layerCache: HTMLCanvasElement,
  viewportTransform: ViewportTransform,
  cssWidth: number,
  cssHeight: number,
): void => {
  context.clearRect(0, 0, cssWidth, cssHeight);
  context.drawImage(
    layerCache,
    -viewportTransform.x,
    -viewportTransform.y,
    cssWidth,
    cssHeight,
    0,
    0,
    cssWidth,
    cssHeight,
  );
};

/**
 * 组合绘制底图、航线与标记点
 */
export const paintAnnotatedWorldMap = (
  context: CanvasRenderingContext2D,
  worldMapImage: CanvasImageSource,
  markers: CanvasWorldMapMarker[],
  routes: WorldMapRoute[],
  palette: MapCanvasPalette,
  activeMarkerId: string | null,
  cssWidth: number,
  cssHeight: number,
  viewportTransform: ViewportTransform,
): void => {
  paintMapBaseLayer(
    context,
    worldMapImage,
    routes,
    palette,
    cssWidth,
    cssHeight,
    viewportTransform,
  );
  paintMapMarkers(
    context,
    markers,
    palette,
    activeMarkerId,
    cssWidth,
    cssHeight,
    viewportTransform,
  );
};
