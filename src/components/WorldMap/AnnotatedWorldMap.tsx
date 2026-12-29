import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactElement } from 'react';
import type { CustomThemeColors, ThemeColor } from '../../hooks/themeContext';
import worldMapBaseSvgUrl from './assets/map-light.svg';
import { loadThemedWorldMapImage } from './worldMapSvgLoader';
import { LoadingIndicator } from '../LoadingIndicator/LoadingIndicator';
import {
  MAP_ZOOM_STEP,
  MAX_MAP_SCALE,
  MIN_MAP_SCALE,
  blitMapLayerCache,
  buildMapLayerCache,
  clampNumber,
  constrainViewportTransform,
  getMapCanvasInteractionMetrics,
  getMapCanvasRenderMetrics,
  hitTestMarkerAtScreen,
  mapCoordinateToScreen,
  paintAnnotatedWorldMap,
  paintMapMarkers,
  projectMapCoordinate,
  readMapCanvasPalette,
} from './canvasMap';
import type { MapCanvasPalette, MapCanvasRenderMetrics, ViewportTransform } from './canvasMap';
import type { AnnotatedWorldMapProps, WorldMapRoute } from './canvasTypes';
import './AnnotatedWorldMap.css';

/** 底图下载与解码的最长等待时间（毫秒） */
const MAP_IMAGE_LOAD_TIMEOUT_MS = 30_000;

/** 短暂的主题切换无需显示渲染提示 */
const MAP_RENDER_INDICATOR_DELAY_MS = 180;

/** 无航线时共用同一数组，便于判断底图缓存是否仍可复用 */
const EMPTY_ROUTES: WorldMapRoute[] = [];

/** 底图离屏缓存失效判断键 */
interface MapLayerCacheKey {
  /** 当前缓存使用的底图 */
  image: HTMLImageElement;
  /** 视口宽度 */
  cssWidth: number;
  /** 视口高度 */
  cssHeight: number;
  /** 地图缩放倍数 */
  scale: number;
  /** 绘制到缓存中的航线数据 */
  routes: WorldMapRoute[];
}

/** 拖拽指针状态 */
interface MapDragState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startViewportX: number;
  startViewportY: number;
}

/** 扩展 Props：支持受控视口与主题 */
export interface AnnotatedWorldMapCanvasProps extends AnnotatedWorldMapProps {
  /** 当前生效的主题模式，用于切换底图 SVG */
  themeMode: 'light' | 'dark';
  /** 当前主题配色，用于在切换时刷新 Canvas 调色板 */
  themeColor: ThemeColor;
  /** 当前明暗模式下生效的自定义配色 */
  customThemeColors?: CustomThemeColors;
  /** 受控视口状态 */
  viewportTransform?: ViewportTransform;
  /** 视口变化回调 */
  onViewportTransformChange?: (next: ViewportTransform) => void;
}

export const AnnotatedWorldMap = ({
  markers,
  routes = EMPTY_ROUTES,
  ariaLabel,
  className,
  themeMode,
  themeColor,
  customThemeColors,
  viewportTransform: controlledViewport,
  onViewportTransformChange,
}: AnnotatedWorldMapCanvasProps): ReactElement => {
  const [hoveredMarkerId, setHoveredMarkerId] = useState<string | null>(null);
  const [focusedMarkerIndex, setFocusedMarkerIndex] = useState<number | null>(null);
  const [internalViewport, setInternalViewport] = useState<ViewportTransform>({
    scale: MIN_MAP_SCALE,
    x: 0,
    y: 0,
  });
  const [isDraggingMap, setIsDraggingMap] = useState(false);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [worldMapImage, setWorldMapImage] = useState<HTMLImageElement | null>(null);
  const [hasMapLoadError, setHasMapLoadError] = useState(false);
  const [showThemeRenderIndicator, setShowThemeRenderIndicator] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const isWorldMapImageReady = worldMapImage !== null;
  const isMapLoading = !isWorldMapImageReady && !hasMapLoadError;
  const isRenderingTheme = isWorldMapImageReady && showThemeRenderIndicator && !hasMapLoadError;

  const dragStateRef = useRef<MapDragState | null>(null);
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapCanvasRef = useRef<HTMLCanvasElement>(null);
  const viewportTransformRef = useRef<ViewportTransform>(internalViewport);
  const redrawMapCanvasRef = useRef<() => void>(() => undefined);
  const pendingRedrawFrameRef = useRef<number | null>(null);
  const mapLayerCacheRef = useRef<HTMLCanvasElement | null>(null);
  const mapLayerCacheKeyRef = useRef<MapLayerCacheKey | null>(null);
  const mapCanvasMetricsRef = useRef<MapCanvasRenderMetrics | null>(null);
  const mapCanvasPaletteRef = useRef<MapCanvasPalette | null>(null);
  const isMapPanInteractingRef = useRef(false);
  const viewportTransform = controlledViewport ?? internalViewport;
  const isMapZoomed = viewportTransform.scale > MIN_MAP_SCALE;
  const hoveredMarker = hoveredMarkerId === null
    ? null
    : markers.find((marker) => marker.id === hoveredMarkerId);
  const focusedMarker = focusedMarkerIndex === null ? null : (markers[focusedMarkerIndex] ?? null);
  const activeMarker = hoveredMarker ?? focusedMarker;
  const tooltipMarkerPosition =
    activeMarker === null ? null : projectMapCoordinate(activeMarker.coordinate);
  const tooltipScreenPosition =
    tooltipMarkerPosition === null || containerSize.width === 0
      ? null
      : mapCoordinateToScreen(
          tooltipMarkerPosition.left,
          tooltipMarkerPosition.top,
          viewportTransform,
          containerSize.width,
          containerSize.height,
        );
  const markerTooltipStyle: CSSProperties | undefined =
    tooltipScreenPosition === null
      ? undefined
      : {
          left: `${tooltipScreenPosition.left}px`,
          top: `${tooltipScreenPosition.top}px`,
        };
  const activeMarkerId = activeMarker?.id ?? null;
  const mapClassName = [
    'annotated-world-map',
    className,
    isMapZoomed ? 'annotated-world-map--zoomed' : '',
    isDraggingMap ? 'annotated-world-map--dragging' : '',
    !isWorldMapImageReady ? 'annotated-world-map--pending' : '',
  ]
    .filter(Boolean)
    .join(' ');

  useEffect((): void => {
    viewportTransformRef.current = viewportTransform;
  }, [viewportTransform]);

  /** 更新视口（受控 / 非受控） */
  const updateViewport = useCallback(
    (updater: (current: ViewportTransform) => ViewportTransform): void => {
      const next = updater(viewportTransformRef.current);
      viewportTransformRef.current = next;
      if (onViewportTransformChange) {
        onViewportTransformChange(next);
      } else {
        setInternalViewport(next);
      }
    },
    [onViewportTransformChange],
  );

  useEffect((): (() => void) => {
    const controller = new AbortController();
    let isCancelled = false;
    let timeout: number | undefined;
    setHasMapLoadError(false);
    setShowThemeRenderIndicator(false);

    const indicatorTimer = window.setTimeout(() => {
      setShowThemeRenderIndicator(true);
    }, MAP_RENDER_INDICATOR_DELAY_MS);

    const loadImage = async (): Promise<void> => {
      try {
        const image = await loadThemedWorldMapImage({
          svgAssetUrl: worldMapBaseSvgUrl,
          mode: themeMode,
          signal: controller.signal,
        });

        if (isCancelled) {
          return;
        }

        setWorldMapImage(image);
      } catch {
        if (!isCancelled) {
          setHasMapLoadError(true);
        }
      } finally {
        window.clearTimeout(timeout);
        window.clearTimeout(indicatorTimer);
        if (!isCancelled) {
          setShowThemeRenderIndicator(false);
        }
      }
    };

    // 等站点主题写入根节点后，先用新配色重绘标记，再异步替换底图。
    const frame = window.requestAnimationFrame(() => {
      mapCanvasPaletteRef.current = null;
      mapLayerCacheRef.current = null;
      mapLayerCacheKeyRef.current = null;
      redrawMapCanvasRef.current();

      // 慢网或资源无响应时结束等待，保留重试入口。
      timeout = window.setTimeout(() => controller.abort(), MAP_IMAGE_LOAD_TIMEOUT_MS);
      void loadImage();
    });

    return (): void => {
      isCancelled = true;
      window.cancelAnimationFrame(frame);
      controller.abort();
      window.clearTimeout(timeout);
      window.clearTimeout(indicatorTimer);
    };
  }, [themeMode, themeColor, customThemeColors, loadAttempt]);

  useEffect((): (() => void) | undefined => {
    const container = mapContainerRef.current;

    if (container === null) {
      return undefined;
    }

    const updateContainerSize = (): void => {
      const rect = container.getBoundingClientRect();
      setContainerSize({ width: rect.width, height: rect.height });
    };

    updateContainerSize();
    const resizeObserver = new ResizeObserver((): void => {
      updateContainerSize();
    });
    resizeObserver.observe(container);

    return (): void => {
      resizeObserver.disconnect();
    };
  }, []);

  const isMapLayerCacheFresh = useCallback((): boolean => {
    const cacheKey = mapLayerCacheKeyRef.current;

    if (cacheKey === null || mapLayerCacheRef.current === null) {
      return false;
    }

    return (
      cacheKey.image === worldMapImage &&
      cacheKey.cssWidth === containerSize.width &&
      cacheKey.cssHeight === containerSize.height &&
      cacheKey.scale === viewportTransformRef.current.scale &&
      cacheKey.routes === routes
    );
  }, [containerSize.height, containerSize.width, routes, worldMapImage]);

  const ensureMapLayerCache = useCallback((): void => {
    const container = mapContainerRef.current;
    const viewportScale = viewportTransformRef.current.scale;

    if (
      container === null ||
      worldMapImage === null ||
      viewportScale <= MIN_MAP_SCALE ||
      containerSize.width <= 0 ||
      containerSize.height <= 0 ||
      isMapLayerCacheFresh()
    ) {
      return;
    }

    const palette = mapCanvasPaletteRef.current ?? readMapCanvasPalette(container);
    mapCanvasPaletteRef.current = palette;
    mapLayerCacheRef.current = buildMapLayerCache(
      worldMapImage,
      routes,
      palette,
      containerSize.width,
      containerSize.height,
      viewportScale,
    );
    mapLayerCacheKeyRef.current = {
      image: worldMapImage,
      cssWidth: containerSize.width,
      cssHeight: containerSize.height,
      scale: viewportScale,
      routes,
    };
  }, [
    containerSize.height,
    containerSize.width,
    isMapLayerCacheFresh,
    routes,
    worldMapImage,
  ]);

  const applyMapCanvasMetrics = (
    canvas: HTMLCanvasElement,
    context: CanvasRenderingContext2D,
    metrics: MapCanvasRenderMetrics,
  ): void => {
    const previousMetrics = mapCanvasMetricsRef.current;

    if (
      previousMetrics === null ||
      previousMetrics.pixelWidth !== metrics.pixelWidth ||
      previousMetrics.pixelHeight !== metrics.pixelHeight ||
      previousMetrics.cssWidth !== metrics.cssWidth ||
      previousMetrics.cssHeight !== metrics.cssHeight
    ) {
      canvas.width = metrics.pixelWidth;
      canvas.height = metrics.pixelHeight;
      canvas.style.width = `${metrics.cssWidth}px`;
      canvas.style.height = `${metrics.cssHeight}px`;
      mapCanvasMetricsRef.current = metrics;
    }

    context.setTransform(metrics.pixelRatio, 0, 0, metrics.pixelRatio, 0, 0);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
  };

  const redrawMapCanvas = useCallback((): void => {
    const canvas = mapCanvasRef.current;
    const container = mapContainerRef.current;

    if (
      canvas === null ||
      container === null ||
      worldMapImage === null ||
      containerSize.width <= 0 ||
      containerSize.height <= 0
    ) {
      return;
    }

    const devicePixelRatio = window.devicePixelRatio || 1;
    const isPanInteracting = isMapPanInteractingRef.current;
    const metrics = isPanInteracting
      ? getMapCanvasInteractionMetrics(
          containerSize.width,
          containerSize.height,
          devicePixelRatio,
        )
      : getMapCanvasRenderMetrics(
          containerSize.width,
          containerSize.height,
          viewportTransformRef.current.scale,
          devicePixelRatio,
        );
    const context = canvas.getContext('2d');

    if (context === null) {
      setWorldMapImage(null);
      setHasMapLoadError(true);
      return;
    }

    applyMapCanvasMetrics(canvas, context, metrics);

    const palette = mapCanvasPaletteRef.current ?? readMapCanvasPalette(container);
    mapCanvasPaletteRef.current = palette;

    const viewport = viewportTransformRef.current;
    const layerCache = mapLayerCacheRef.current;
    const canUseLayerCache =
      isPanInteracting &&
      viewport.scale > MIN_MAP_SCALE &&
      layerCache !== null &&
      isMapLayerCacheFresh();

    if (canUseLayerCache) {
      blitMapLayerCache(context, layerCache, viewport, metrics.cssWidth, metrics.cssHeight);
      paintMapMarkers(
        context,
        markers,
        palette,
        activeMarkerId,
        metrics.cssWidth,
        metrics.cssHeight,
        viewport,
      );
      return;
    }

    paintAnnotatedWorldMap(
      context,
      worldMapImage,
      markers,
      routes,
      palette,
      activeMarkerId,
      metrics.cssWidth,
      metrics.cssHeight,
      viewport,
    );

    if (viewport.scale > MIN_MAP_SCALE) {
      ensureMapLayerCache();
    } else {
      mapLayerCacheRef.current = null;
      mapLayerCacheKeyRef.current = null;
    }
  }, [
    activeMarkerId,
    containerSize.height,
    containerSize.width,
    ensureMapLayerCache,
    isMapLayerCacheFresh,
    markers,
    routes,
    worldMapImage,
  ]);

  useEffect((): void => {
    redrawMapCanvasRef.current = redrawMapCanvas;
  }, [redrawMapCanvas]);

  const scheduleMapRedraw = useCallback((): void => {
    if (pendingRedrawFrameRef.current !== null) {
      return;
    }

    pendingRedrawFrameRef.current = requestAnimationFrame((): void => {
      pendingRedrawFrameRef.current = null;
      redrawMapCanvasRef.current();
    });
  }, []);

  const cancelScheduledMapRedraw = useCallback((): void => {
    if (pendingRedrawFrameRef.current === null) {
      return;
    }

    cancelAnimationFrame(pendingRedrawFrameRef.current);
    pendingRedrawFrameRef.current = null;
  }, []);

  useEffect((): void => {
    redrawMapCanvas();
  }, [redrawMapCanvas, viewportTransform]);

  useEffect((): (() => void) => {
    return (): void => {
      cancelScheduledMapRedraw();
    };
  }, [cancelScheduledMapRedraw]);

  const zoomMapFromWheel = useCallback(
    (event: WheelEvent): void => {
      if (!isWorldMapImageReady) return;
      event.preventDefault();
      event.stopPropagation();

      const container = event.currentTarget;

      if (!(container instanceof HTMLDivElement)) {
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const localPointerX = event.clientX - containerRect.left;
      const localPointerY = event.clientY - containerRect.top;
      const scaleMultiplier = event.deltaY < 0 ? MAP_ZOOM_STEP : 1 / MAP_ZOOM_STEP;

      updateViewport((currentViewportTransform): ViewportTransform => {
        const nextScale = clampNumber(
          currentViewportTransform.scale * scaleMultiplier,
          MIN_MAP_SCALE,
          MAX_MAP_SCALE,
        );
        const mapPointX =
          (localPointerX - currentViewportTransform.x) / currentViewportTransform.scale;
        const mapPointY =
          (localPointerY - currentViewportTransform.y) / currentViewportTransform.scale;

        return constrainViewportTransform(
          {
            scale: nextScale,
            x: localPointerX - mapPointX * nextScale,
            y: localPointerY - mapPointY * nextScale,
          },
          containerRect.width,
          containerRect.height,
        );
      });
    },
    [isWorldMapImageReady, updateViewport],
  );

  useEffect((): (() => void) | undefined => {
    const container = mapContainerRef.current;

    if (container === null) {
      return undefined;
    }

    container.addEventListener('wheel', zoomMapFromWheel, { passive: false });

    return (): void => {
      container.removeEventListener('wheel', zoomMapFromWheel);
    };
  }, [zoomMapFromWheel]);

  const startMapDrag = (event: PointerEvent): void => {
    if (
      !isWorldMapImageReady ||
      event.button !== 0 ||
      !isMapZoomed ||
      (event.target instanceof Element &&
        event.target.closest('.annotated-world-map__tooltip') !== null)
    ) {
      return;
    }

    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startViewportX: viewportTransform.x,
      startViewportY: viewportTransform.y,
    };
    isMapPanInteractingRef.current = true;
    mapCanvasMetricsRef.current = null;
    ensureMapLayerCache();
    setIsDraggingMap(true);
    setHoveredMarkerId(null);
    scheduleMapRedraw();
  };

  const dragMap = (event: PointerEvent): void => {
    const dragState = dragStateRef.current;

    if (!dragState || dragState.pointerId !== event.pointerId) {
      return;
    }

    const nextViewportTransform = constrainViewportTransform(
      {
        scale: viewportTransformRef.current.scale,
        x: dragState.startViewportX + event.clientX - dragState.startClientX,
        y: dragState.startViewportY + event.clientY - dragState.startClientY,
      },
      containerSize.width,
      containerSize.height,
    );

    viewportTransformRef.current = nextViewportTransform;
    scheduleMapRedraw();
  };

  const stopMapDrag = (event: PointerEvent): void => {
    if (dragStateRef.current?.pointerId === event.pointerId) {
      dragStateRef.current = null;
      isMapPanInteractingRef.current = false;
      mapCanvasMetricsRef.current = null;
      setIsDraggingMap(false);
      event.currentTarget.releasePointerCapture(event.pointerId);
      cancelScheduledMapRedraw();
      updateViewport(() => ({ ...viewportTransformRef.current }));
      redrawMapCanvasRef.current();
    }
  };

  const handleMapPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (dragStateRef.current !== null) {
      dragMap(event);
      return;
    }

    if (!isWorldMapImageReady || containerSize.width === 0) {
      return;
    }

    // 在浮层及其与标记之间的区域内保留高亮，方便进入照片链接。
    if (event.target instanceof Element && event.target.closest('.annotated-world-map__tooltip')) {
      return;
    }

    const containerRect = event.currentTarget.getBoundingClientRect();
    const markerUnderPointer = hitTestMarkerAtScreen(
      markers,
      event.clientX - containerRect.left,
      event.clientY - containerRect.top,
      viewportTransformRef.current,
      containerSize.width,
      containerSize.height,
    );

    setHoveredMarkerId(markerUnderPointer?.id ?? null);
  };

  const handleMapPointerLeave = (): void => {
    if (dragStateRef.current !== null) {
      return;
    }

    setHoveredMarkerId(null);
  };

  const handleCanvasKeyDown = (event: KeyboardEvent): void => {
    if (!isWorldMapImageReady) return;
    // 复用原有视口约束，为滚轮缩放和拖动补充键盘等价操作。
    if (['+', '=', '-', 'Home'].includes(event.key) || (event.shiftKey && event.key.startsWith('Arrow'))) {
      event.preventDefault();
      updateViewport((current) => {
        if (event.key === 'Home') return { scale: MIN_MAP_SCALE, x: 0, y: 0 };
        const nextScale = clampNumber(
          current.scale * (event.key === '-' ? 1 / MAP_ZOOM_STEP : ['+', '='].includes(event.key) ? MAP_ZOOM_STEP : 1),
          MIN_MAP_SCALE,
          MAX_MAP_SCALE,
        );
        const ratio = nextScale / current.scale;
        const step = 32;
        return constrainViewportTransform({
          scale: nextScale,
          x: containerSize.width / 2 - (containerSize.width / 2 - current.x) * ratio
            + (event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0),
          y: containerSize.height / 2 - (containerSize.height / 2 - current.y) * ratio
            + (event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0),
        }, containerSize.width, containerSize.height);
      });
      return;
    }
    if (markers.length === 0) {
      return;
    }

    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      setFocusedMarkerIndex((currentIndex): number => {
        return currentIndex === null ? 0 : (currentIndex + 1) % markers.length;
      });
      setHoveredMarkerId(null);
      return;
    }

    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      setFocusedMarkerIndex((currentIndex): number => {
        return currentIndex === null
          ? markers.length - 1
          : (currentIndex - 1 + markers.length) % markers.length;
      });
      setHoveredMarkerId(null);
    }
  };

  const mapCanvasLabel =
    activeMarker === null
      ? `${ariaLabel}。滚轮或加减键缩放，Home 复位，Shift 加方向键平移；方向键可依次聚焦标记点。`
      : `${ariaLabel}。当前标记：${activeMarker.description ? `${activeMarker.name}，${activeMarker.description}` : activeMarker.name}`;

  return (
    <div
      ref={mapContainerRef}
      className={mapClassName}
      aria-busy={isMapLoading || isRenderingTheme}
      onPointerDown={startMapDrag}
      onPointerMove={handleMapPointerMove}
      onPointerUp={stopMapDrag}
      onPointerCancel={stopMapDrag}
      onPointerLeave={handleMapPointerLeave}
      onBlur={(event) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          setFocusedMarkerIndex(null);
          setHoveredMarkerId(null);
        }
      }}
    >
      <canvas
        ref={mapCanvasRef}
        className="annotated-world-map__canvas"
        role="group"
        aria-roledescription="交互地图"
        aria-label={mapCanvasLabel}
        aria-hidden={!isWorldMapImageReady}
        tabIndex={isWorldMapImageReady ? 0 : -1}
        onKeyDown={handleCanvasKeyDown}
      />
      {!isWorldMapImageReady || hasMapLoadError || isRenderingTheme ? (
        <div
          className={isWorldMapImageReady
            ? 'annotated-world-map__theme-feedback'
            : 'annotated-world-map__feedback'}
        >
          {hasMapLoadError ? (
            <div className="annotated-world-map__error">
              <span role="status">
                {isWorldMapImageReady ? '地图主题渲染失败' : '地图加载失败'}
              </span>
              <button
                type="button"
                onClick={() => {
                  setHasMapLoadError(false);
                  setLoadAttempt((attempt) => attempt + 1);
                }}
              >
                {isWorldMapImageReady ? '重试' : '重新加载'}
              </button>
            </div>
          ) : (
            <LoadingIndicator label={isWorldMapImageReady ? '渲染中…' : '正在加载地图…'} />
          )}
        </div>
      ) : null}
      {isWorldMapImageReady && activeMarker && markerTooltipStyle ? (
        <div className="annotated-world-map__tooltip" style={markerTooltipStyle}>
          <strong className="annotated-world-map__tooltip-title">{activeMarker.name}</strong>
          {activeMarker.description ? (
            <p className="annotated-world-map__tooltip-desc">{activeMarker.description}</p>
          ) : null}
          {activeMarker.imgUrl ? (
            <a
              className="annotated-world-map__tooltip-link"
              href={activeMarker.imgUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`查看照片：${activeMarker.name}（新窗口）`}
            >
              查看照片
            </a>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
