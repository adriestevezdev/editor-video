const TRACK_COUNT = 3;
const HISTORY_LIMIT = 80;
const EDGE_SCROLL_ZONE = 72;
const EDGE_SCROLL_MAX_STEP = 30;
const TRACK_LABEL_WIDTH = 38;
const MIN_CLIP_DURATION = 0.1;
const DEFAULT_IMAGE_DURATION = 5;
const MIN_CLIP_SCALE = 0.08;
const MAX_CLIP_SCALE = 6;
const PREVIEW_SNAP_PX = 14;
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const IMPORTABLE_EXTENSIONS = new Set([
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
  ".mkv",
  ".avi",
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
]);
const IMPORTABLE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const state = {
  source: null,
  sources: {},
  clips: [],
  selectedClipId: null,
  playhead: 0,
  zoom: 1,
  playingTimeline: false,
  scrubbing: false,
  dragClipId: null,
  activeJob: null,
  pendingSeek: null,
  stillPlaybackFrame: 0,
  suppressVideoPause: false,
  resizeClipId: null,
  history: {
    undo: [],
    redo: [],
    restoring: false,
  },
};

const els = {
  fileInput: document.querySelector("#fileInput"),
  libraryList: document.querySelector("#libraryList"),
  libraryCount: document.querySelector("#libraryCount"),
  previewFrame: document.querySelector(".preview-frame"),
  previewStage: document.querySelector("#previewStage"),
  previewTransform: document.querySelector("#previewTransform"),
  video: document.querySelector("#video"),
  imagePreview: document.querySelector("#imagePreview"),
  emptyPreview: document.querySelector("#emptyPreview"),
  currentTime: document.querySelector("#currentTime"),
  duration: document.querySelector("#duration"),
  zoomOutButton: document.querySelector("#zoomOutButton"),
  zoomFitButton: document.querySelector("#zoomFitButton"),
  zoomInButton: document.querySelector("#zoomInButton"),
  duplicateButton: document.querySelector("#duplicateButton"),
  clearTimelineButton: document.querySelector("#clearTimelineButton"),
  outputName: document.querySelector("#outputName"),
  exportButton: document.querySelector("#exportButton"),
  exportStatus: document.querySelector("#exportStatus"),
  exportProgress: document.querySelector("#exportProgress"),
  exportProgressBar: document.querySelector("#exportProgressBar"),
  exportProgressText: document.querySelector("#exportProgressText"),
  downloadLink: document.querySelector("#downloadLink"),
  totalDuration: document.querySelector("#totalDuration"),
  clipCount: document.querySelector("#clipCount"),
  timeline: document.querySelector("#timeline"),
  clipTemplate: document.querySelector("#clipTemplate"),
};

function formatTime(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(value / 60);
  const wholeSeconds = Math.floor(value % 60);
  const milliseconds = Math.floor((value - Math.floor(value)) * 1000);
  return `${String(minutes).padStart(2, "0")}:${String(wholeSeconds).padStart(2, "0")}.${String(milliseconds).padStart(3, "0")}`;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function newId() {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }
  return `clip-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function fileExtension(name) {
  const match = String(name || "").toLowerCase().match(/\.[^.]+$/);
  return match ? match[0] : "";
}

function isImportableFile(file) {
  if (!file) return false;
  if (file.type?.startsWith("video/") || IMPORTABLE_IMAGE_TYPES.has(file.type)) return true;
  return IMPORTABLE_EXTENSIONS.has(fileExtension(file.name));
}

function importableFiles(fileList) {
  return Array.from(fileList || []).filter(isImportableFile);
}

function dataTransferHasFiles(dataTransfer) {
  return Array.from(dataTransfer?.types || []).includes("Files");
}

function isImageSource(source) {
  if (source?.metadata?.mediaType === "image") return true;
  const name = source?.originalName || source?.storedName || source?.url || "";
  return IMAGE_EXTENSIONS.has(fileExtension(name));
}

function sourceDuration(source) {
  const duration = Number(source?.metadata?.duration || 0);
  if (isImageSource(source)) return Math.max(DEFAULT_IMAGE_DURATION, duration);
  return duration;
}

function clipScale(clip) {
  return clamp(Number(clip?.scale) || 1, MIN_CLIP_SCALE, MAX_CLIP_SCALE);
}

function clipOffsetX(clip) {
  return Number.isFinite(Number(clip?.x)) ? Number(clip.x) : 0;
}

function clipOffsetY(clip) {
  return Number.isFinite(Number(clip?.y)) ? Number(clip.y) : 0;
}

function setClipTransform(clip, scale, x, y) {
  clip.scale = Number(clamp(scale, MIN_CLIP_SCALE, MAX_CLIP_SCALE).toFixed(3));
  clip.x = Number(clamp(x, -2, 2).toFixed(4));
  clip.y = Number(clamp(y, -2, 2).toFixed(4));
}

function outputSource() {
  const sourceIds = state.clips.map((clip) => clip.sourceId);
  return (
    sourceIds.map(sourceById).find((source) => source && !isImageSource(source)) ||
    sourceIds.map(sourceById).find(Boolean) ||
    state.source ||
    null
  );
}

function outputAspect() {
  const source = outputSource();
  const width = Number(source?.metadata?.width || 16);
  const height = Number(source?.metadata?.height || 9);
  return width > 0 && height > 0 ? width / height : 16 / 9;
}

function updatePreviewStage() {
  const frame = els.previewFrame.getBoundingClientRect();
  const aspect = outputAspect();
  let width = frame.width;
  let height = width / aspect;
  if (height > frame.height) {
    height = frame.height;
    width = height * aspect;
  }
  els.previewStage.style.width = `${Math.max(1, width)}px`;
  els.previewStage.style.height = `${Math.max(1, height)}px`;
}

function clipDuration(clip) {
  return Math.max(0, Number(clip.end) - Number(clip.start));
}

function clipTimelineStart(clip) {
  return Math.max(0, Number(clip.timelineStart) || 0);
}

function clipTrack(clip) {
  return clamp(Number.isFinite(Number(clip.track)) ? Number(clip.track) : 1, 0, TRACK_COUNT - 1);
}

function totalTimelineDuration() {
  return state.clips.reduce((total, clip) => Math.max(total, clipTimelineStart(clip) + clipDuration(clip)), 0);
}

function visibleTimelineDuration() {
  return Math.max(60, totalTimelineDuration());
}

function selectedClip() {
  return state.clips.find((clip) => clip.id === state.selectedClipId) || null;
}

function timelineSegments() {
  return state.clips.map((clip, index) => {
    const duration = clipDuration(clip);
    const timelineStart = clipTimelineStart(clip);
    return {
      clip,
      index,
      timelineStart,
      timelineEnd: timelineStart + duration,
      duration,
    };
  });
}

function segmentAtTimelineTime(time) {
  const segments = timelineSegments();
  if (!segments.length) return null;
  const point = clamp(time, 0, totalTimelineDuration());
  return (
    segments
      .filter((segment) => point >= segment.timelineStart && point < segment.timelineEnd)
      .sort((a, b) => clipTrack(a.clip) - clipTrack(b.clip) || b.index - a.index)[0] || null
  );
}

function segmentForClip(id) {
  return timelineSegments().find((segment) => segment.clip.id === id) || null;
}

function rangesOverlap(startA, endA, startB, endB) {
  const epsilon = 0.001;
  return startA < endB - epsilon && endA > startB + epsilon;
}

function trackHasSpace(track, start, end, options = {}) {
  return !timelineSegments().some((segment) => {
    if (segment.clip.id === options.ignoreClipId) return false;
    if (clipTrack(segment.clip) !== track) return false;
    return rangesOverlap(start, end, segment.timelineStart, segment.timelineEnd);
  });
}

function firstFreeTrack(start, duration, preferredTrack = 1, options = {}) {
  const safeStart = Math.max(0, Number(start) || 0);
  const safeDuration = Math.max(MIN_CLIP_DURATION, Number(duration) || MIN_CLIP_DURATION);
  const end = safeStart + safeDuration;
  const preferred = clipTrack({ track: preferredTrack });
  const order = [preferred, ...Array.from({ length: TRACK_COUNT }, (_, index) => index).filter((index) => index !== preferred)];
  return order.find((track) => trackHasSpace(track, safeStart, end, options)) ?? preferred;
}

function projectSnapshot() {
  return {
    clips: state.clips.map((clip) => ({ ...clip })),
    selectedClipId: state.selectedClipId,
    playhead: state.playhead,
  };
}

function snapshotKey(snapshot) {
  return JSON.stringify(snapshot);
}

function pushHistory() {
  if (state.history.restoring) return;
  const snapshot = projectSnapshot();
  const last = state.history.undo[state.history.undo.length - 1];
  if (last && snapshotKey(last) === snapshotKey(snapshot)) return;
  state.history.undo.push(snapshot);
  if (state.history.undo.length > HISTORY_LIMIT) state.history.undo.shift();
  state.history.redo = [];
}

function restoreProject(snapshot, message) {
  state.history.restoring = true;
  pausePreview();
  state.clips = snapshot.clips.map((clip) => ({ ...clip }));
  state.selectedClipId = snapshot.selectedClipId;
  state.playhead = snapshot.playhead;
  if (!state.clips.some((clip) => clip.id === state.selectedClipId)) {
    state.selectedClipId = state.clips[0]?.id || null;
  }
  renderTimeline();
  if (state.clips.length) {
    seekTimeline(state.playhead, { render: false });
  } else {
    state.playhead = 0;
    els.currentTime.textContent = "00:00.000";
    els.duration.textContent = "00:00.000";
  }
  state.history.restoring = false;
  setStatus(message);
}

function undoProject() {
  if (!state.history.undo.length) {
    setStatus("No hay cambios para deshacer.");
    return;
  }
  const current = projectSnapshot();
  const previous = state.history.undo.pop();
  state.history.redo.push(current);
  restoreProject(previous, "Cambio deshecho.");
}

function redoProject() {
  if (!state.history.redo.length) {
    setStatus("No hay cambios para rehacer.");
    return;
  }
  const current = projectSnapshot();
  const next = state.history.redo.pop();
  state.history.undo.push(current);
  restoreProject(next, "Cambio rehecho.");
}

function setStatus(message, isError = false) {
  els.exportStatus.textContent = message;
  els.exportStatus.classList.toggle("error", isError);
}

function resetExportProgress() {
  els.exportProgress.hidden = true;
  els.exportProgressBar.style.width = "0%";
  els.exportProgressText.textContent = "0%";
}

function updateExportProgress(progress) {
  const percent = clamp(Number(progress?.percent) || 0, 0, 100);
  els.exportProgress.hidden = false;
  els.exportProgressBar.style.width = `${percent}%`;
  const processed = Number(progress?.processedSeconds || 0);
  const total = Number(progress?.totalSeconds || 0);
  const decimals = percent > 0 && percent < 10 ? 1 : 0;
  const timeText = total ? ` · ${formatTime(processed)} / ${formatTime(total)}` : "";
  els.exportProgressText.textContent = `${percent.toFixed(decimals)}%${timeText}`;
}

function rememberSource(source) {
  if (!source?.id) return null;
  state.sources[source.id] = source;
  return source;
}

function sourceById(sourceId) {
  return state.sources[sourceId] || null;
}

function sourceForClip(clip) {
  return sourceById(clip?.sourceId);
}

function mediaElementForSource(source) {
  return isImageSource(source) ? els.imagePreview : els.video;
}

function clearPreviewTransform() {
  els.previewTransform.hidden = true;
  els.video.style.transform = "";
  els.imagePreview.style.transform = "";
}

function previewContentRect(source) {
  updatePreviewStage();
  const stageRect = els.previewStage.getBoundingClientRect();
  const width = Number(source?.metadata?.width || 16);
  const height = Number(source?.metadata?.height || 9);
  const aspect = width > 0 && height > 0 ? width / height : 16 / 9;
  const stageAspect = stageRect.width / Math.max(1, stageRect.height);
  let contentWidth = stageRect.width;
  let contentHeight = stageRect.height;
  if (aspect > stageAspect) {
    contentHeight = stageRect.width / aspect;
  } else {
    contentWidth = stageRect.height * aspect;
  }
  return {
    frame: stageRect,
    left: (stageRect.width - contentWidth) / 2,
    top: (stageRect.height - contentHeight) / 2,
    width: contentWidth,
    height: contentHeight,
  };
}

function updatePreviewTransform() {
  updatePreviewStage();
  const clip = selectedClip();
  const source = sourceForClip(clip);
  if (!clip || !source || state.source?.id !== source.id || els.emptyPreview.hidden === false) {
    clearPreviewTransform();
    return;
  }

  const media = mediaElementForSource(source);
  const rect = previewContentRect(source);
  const scale = clipScale(clip);
  const offsetX = clipOffsetX(clip);
  const offsetY = clipOffsetY(clip);
  const centerX = rect.left + rect.width / 2 + offsetX * rect.frame.width;
  const centerY = rect.top + rect.height / 2 + offsetY * rect.frame.height;
  const boxWidth = rect.width * scale;
  const boxHeight = rect.height * scale;

  els.video.style.transform = "";
  els.imagePreview.style.transform = "";
  media.style.transform = `translate(${offsetX * rect.frame.width}px, ${offsetY * rect.frame.height}px) scale(${scale})`;

  els.previewTransform.hidden = false;
  els.previewTransform.style.left = `${centerX - boxWidth / 2}px`;
  els.previewTransform.style.top = `${centerY - boxHeight / 2}px`;
  els.previewTransform.style.width = `${boxWidth}px`;
  els.previewTransform.style.height = `${boxHeight}px`;
}

function previewBox(rect, scale, x, y) {
  const centerX = rect.left + rect.width / 2 + x * rect.frame.width;
  const centerY = rect.top + rect.height / 2 + y * rect.frame.height;
  const width = rect.width * scale;
  const height = rect.height * scale;
  return {
    left: centerX - width / 2,
    right: centerX + width / 2,
    top: centerY - height / 2,
    bottom: centerY + height / 2,
    centerX,
    centerY,
    width,
    height,
  };
}

function snapPreviewMove(rect, scale, x, y) {
  let snappedX = x;
  let snappedY = y;
  const box = previewBox(rect, scale, snappedX, snappedY);
  const stageWidth = rect.frame.width;
  const stageHeight = rect.frame.height;

  if (Math.abs(box.left) <= PREVIEW_SNAP_PX) {
    snappedX += -box.left / stageWidth;
  } else if (Math.abs(stageWidth - box.right) <= PREVIEW_SNAP_PX) {
    snappedX += (stageWidth - box.right) / stageWidth;
  } else if (Math.abs(box.centerX - stageWidth / 2) <= PREVIEW_SNAP_PX) {
    snappedX += (stageWidth / 2 - box.centerX) / stageWidth;
  }

  const movedBox = previewBox(rect, scale, snappedX, snappedY);
  if (Math.abs(movedBox.top) <= PREVIEW_SNAP_PX) {
    snappedY += -movedBox.top / stageHeight;
  } else if (Math.abs(stageHeight - movedBox.bottom) <= PREVIEW_SNAP_PX) {
    snappedY += (stageHeight - movedBox.bottom) / stageHeight;
  } else if (Math.abs(movedBox.centerY - stageHeight / 2) <= PREVIEW_SNAP_PX) {
    snappedY += (stageHeight / 2 - movedBox.centerY) / stageHeight;
  }

  return { x: snappedX, y: snappedY };
}

function snapPreviewScale(rect, scale, x, y, baseScale) {
  let nextScale = clamp(scale, MIN_CLIP_SCALE, MAX_CLIP_SCALE);
  const stageWidth = rect.frame.width;
  const stageHeight = rect.frame.height;
  const box = previewBox(rect, nextScale, x, y);
  const candidates = [];

  if (Math.abs(box.left) <= PREVIEW_SNAP_PX) {
    candidates.push((2 * box.centerX) / rect.width);
  }
  if (Math.abs(stageWidth - box.right) <= PREVIEW_SNAP_PX) {
    candidates.push((2 * (stageWidth - box.centerX)) / rect.width);
  }
  if (Math.abs(box.top) <= PREVIEW_SNAP_PX) {
    candidates.push((2 * box.centerY) / rect.height);
  }
  if (Math.abs(stageHeight - box.bottom) <= PREVIEW_SNAP_PX) {
    candidates.push((2 * (stageHeight - box.centerY)) / rect.height);
  }

  if (candidates.length) {
    const growing = nextScale >= baseScale;
    const valid = candidates
      .filter((candidate) => Number.isFinite(candidate) && candidate > 0)
      .map((candidate) => clamp(candidate, MIN_CLIP_SCALE, MAX_CLIP_SCALE));
    if (valid.length) {
      nextScale = growing ? Math.min(...valid.filter((candidate) => candidate >= baseScale), ...valid) : Math.max(...valid);
    }
  }

  const limit = Math.min(
    (2 * box.centerX) / rect.width,
    (2 * (stageWidth - box.centerX)) / rect.width,
    (2 * box.centerY) / rect.height,
    (2 * (stageHeight - box.centerY)) / rect.height,
  );
  if (Number.isFinite(limit) && limit > 0 && nextScale > limit && scale >= baseScale) {
    nextScale = limit;
  }

  return clamp(nextScale, MIN_CLIP_SCALE, MAX_CLIP_SCALE);
}

function startPreviewTransform(event) {
  const clip = selectedClip();
  const source = sourceForClip(clip);
  if (!clip || !source || state.source?.id !== source.id) return;
  event.preventDefault();
  event.stopPropagation();
  pausePreview();

  const mode = event.target.dataset.handle || "move";
  const rect = previewContentRect(source);
  const baseScale = clipScale(clip);
  const baseX = clipOffsetX(clip);
  const baseY = clipOffsetY(clip);
  const startX = event.clientX;
  const startY = event.clientY;
  const boxWidth = rect.width * baseScale;
  const boxHeight = rect.height * baseScale;
  let pushedHistory = false;
  let changed = false;

  const handleMove = (moveEvent) => {
    moveEvent.preventDefault();
    const dx = moveEvent.clientX - startX;
    const dy = moveEvent.clientY - startY;
    let nextScale = baseScale;
    let nextX = baseX;
    let nextY = baseY;

    if (mode === "move") {
      nextX = baseX + dx / Math.max(1, rect.frame.width);
      nextY = baseY + dy / Math.max(1, rect.frame.height);
      const snapped = snapPreviewMove(rect, baseScale, nextX, nextY);
      nextX = snapped.x;
      nextY = snapped.y;
    } else {
      const dirX = mode.includes("e") ? 1 : -1;
      const dirY = mode.includes("s") ? 1 : -1;
      const scaleX = (boxWidth + dirX * dx * 2) / Math.max(1, boxWidth);
      const scaleY = (boxHeight + dirY * dy * 2) / Math.max(1, boxHeight);
      nextScale = baseScale * Math.max(scaleX, scaleY);
      nextScale = snapPreviewScale(rect, nextScale, nextX, nextY, baseScale);
    }

    const before = `${clipScale(clip)}:${clipOffsetX(clip)}:${clipOffsetY(clip)}`;
    const normalizedScale = clamp(nextScale, MIN_CLIP_SCALE, MAX_CLIP_SCALE);
    const normalizedX = clamp(nextX, -2, 2);
    const normalizedY = clamp(nextY, -2, 2);
    const after = `${Number(normalizedScale.toFixed(3))}:${Number(normalizedX.toFixed(4))}:${Number(normalizedY.toFixed(4))}`;
    if (before === after) return;
    if (!pushedHistory) {
      pushHistory();
      pushedHistory = true;
    }
    setClipTransform(clip, normalizedScale, normalizedX, normalizedY);
    changed = true;
    updatePreviewTransform();
  };

  const stopTransform = () => {
    window.removeEventListener("pointermove", handleMove);
    window.removeEventListener("pointerup", stopTransform);
    window.removeEventListener("pointercancel", stopTransform);
    if (changed) {
      setStatus(`Tamano/posicion ajustados: ${Math.round(clipScale(clip) * 100)}%.`);
    }
  };

  window.addEventListener("pointermove", handleMove);
  window.addEventListener("pointerup", stopTransform);
  window.addEventListener("pointercancel", stopTransform);
}

function cancelStillPlayback() {
  if (!state.stillPlaybackFrame) return;
  window.cancelAnimationFrame(state.stillPlaybackFrame);
  state.stillPlaybackFrame = 0;
}

function pauseVideoElement(options = {}) {
  if (options.preserveTimeline) {
    state.suppressVideoPause = true;
    window.setTimeout(() => {
      state.suppressVideoPause = false;
    }, 250);
  }
  els.video.pause();
}

function setPreviewSource(source) {
  if (!source) return false;
  const changed = state.source?.id !== source.id || els.video.getAttribute("src") !== source.url || els.imagePreview.getAttribute("src") !== source.url;
  state.source = source;
  els.emptyPreview.hidden = true;
  if (isImageSource(source)) {
    pauseVideoElement({ preserveTimeline: state.playingTimeline });
    els.video.hidden = true;
    els.video.removeAttribute("src");
    els.imagePreview.hidden = false;
    if (changed) {
      els.imagePreview.src = source.url;
      els.imagePreview.alt = source.originalName || "";
    }
    updatePreviewTransform();
    return changed;
  }
  els.imagePreview.hidden = true;
  els.imagePreview.removeAttribute("src");
  els.imagePreview.alt = "";
  els.video.hidden = false;
  if (changed) {
    els.video.src = source.url;
    els.video.load();
  }
  updatePreviewTransform();
  return changed;
}

function playPreviewAfterSeek() {
  els.video.play().catch((error) => {
    stopTimelinePlayback();
    setStatus(error.message, true);
  });
}

function seekVideoToSourceTime(sourceId, sourceTime, options = {}) {
  const source = sourceById(sourceId);
  if (!source) {
    setStatus("Fuente no encontrada en la biblioteca.", true);
    return;
  }
  if (isImageSource(source)) {
    setPreviewSource(source);
    updatePlayhead();
    return;
  }
  const changed = setPreviewSource(source);
  const target = clamp(sourceTime, 0, Number(source.metadata?.duration || sourceTime || 0));
  if (changed && els.video.readyState < 1) {
    state.pendingSeek = { sourceId: source.id, time: target, play: Boolean(options.play) };
    return;
  }
  try {
    els.video.currentTime = target;
  } catch {
    state.pendingSeek = { sourceId: source.id, time: target, play: Boolean(options.play) };
    return;
  }
  if (options.play) playPreviewAfterSeek();
}

function thumbnailUrl(clip, time) {
  const source = sourceForClip(clip);
  if (!source) return "";
  if (isImageSource(source)) return source.url;
  const params = new URLSearchParams({
    sourceId: clip.sourceId,
    time: String(Math.max(0, time).toFixed(2)),
  });
  return `/api/thumbnail?${params.toString()}`;
}

function sourceThumbnailUrl(source) {
  if (isImageSource(source)) return source.url;
  const duration = Number(source.metadata?.duration || 0);
  const time = duration > 0 ? Math.min(Math.max(duration * 0.08, 0.2), duration * 0.5) : 0;
  const params = new URLSearchParams({
    sourceId: source.id,
    time: time.toFixed(2),
  });
  return `/api/thumbnail?${params.toString()}`;
}

function waveformUrl(clip, pixelWidth) {
  if (!sourceForClip(clip)) return "";
  const width = clamp(Math.ceil(pixelWidth / 200) * 200, 600, 24000);
  const params = new URLSearchParams({
    sourceId: clip.sourceId,
    start: clip.start.toFixed(3),
    end: clip.end.toFixed(3),
    width: String(width),
  });
  return `/api/waveform?${params.toString()}`;
}

function createFullSourceClip(source) {
  const duration = sourceDuration(source);
  return {
    id: newId(),
    label: source.originalName || "Media",
    sourceId: source.id,
    start: 0,
    end: Number(duration.toFixed(3)),
    timelineStart: 0,
    track: 1,
    scale: 1,
    x: 0,
    y: 0,
  };
}

function addSourceToTimeline(source, options = {}) {
  rememberSource(source);
  state.playingTimeline = false;
  const duration = sourceDuration(source);
  if (duration <= 0) {
    setStatus("No se pudo leer la duracion del medio.", true);
    return;
  }

  const fullClip = createFullSourceClip(source);
  fullClip.timelineStart = Math.max(0, Number(options.timelineStart) || 0);
  fullClip.track = firstFreeTrack(fullClip.timelineStart, clipDuration(fullClip), options.track ?? 1);
  pushHistory();
  state.clips.push(fullClip);
  state.selectedClipId = fullClip.id;
  const segment = segmentForClip(fullClip.id);
  state.playhead = segment?.timelineStart || 0;
  els.duration.textContent = formatTime(totalTimelineDuration());
  setStatus("Clip anadido a la timeline.");
  renderTimeline();
  seekTimeline(state.playhead, { render: false });
}

function clearPreviewState(message = "Timeline vacia.") {
  pausePreview();
  state.source = null;
  state.pendingSeek = null;
  state.clips = [];
  state.selectedClipId = null;
  state.playhead = 0;
  state.activeJob = null;
  els.video.hidden = true;
  els.video.removeAttribute("src");
  els.video.load();
  els.imagePreview.hidden = true;
  els.imagePreview.removeAttribute("src");
  els.imagePreview.alt = "";
  clearPreviewTransform();
  els.emptyPreview.hidden = false;
  els.currentTime.textContent = "00:00.000";
  els.duration.textContent = "00:00.000";
  els.totalDuration.textContent = "00:00.000";
  els.downloadLink.hidden = true;
  resetExportProgress();
  setStatus(message);
  renderTimeline();
}

async function apiJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body instanceof Blob ? {} : { "Content-Type": "application/json" }),
      ...(options.headers || {}),
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `Error HTTP ${response.status}`);
  }
  return payload;
}

async function importMedia(file) {
  if (!file) return;
  setStatus(`Importando ${file.name}...`);
  els.downloadLink.hidden = true;
  const response = await fetch(`/api/import?filename=${encodeURIComponent(file.name)}`, {
    method: "POST",
    body: file,
    headers: { "Content-Type": "application/octet-stream" },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "No se pudo importar el archivo.");
  }
  rememberSource(payload.source);
  setStatus("Medio importado en la biblioteca.");
  return payload.source;
}

async function importMediaFiles(files, options = {}) {
  const selectedFiles = importableFiles(files);
  if (!selectedFiles.length) {
    setStatus("No hay videos o imagenes compatibles para importar.", true);
    return;
  }
  let nextTimelineStart = Math.max(0, Number(options.timelineStart) || 0);
  for (const file of selectedFiles) {
    const source = await importMedia(file);
    if (options.addToTimeline && source) {
      addSourceToTimeline(source, {
        timelineStart: nextTimelineStart,
        track: options.track,
      });
      nextTimelineStart += Number(source.metadata?.duration || 0);
    }
  }
  await loadLibrary();
}

async function loadLibrary() {
  const payload = await apiJson("/api/library");
  const sources = payload.sources || [];
  for (const source of sources) rememberSource(source);
  els.libraryCount.textContent = String(sources.length);
  els.libraryList.replaceChildren();
  if (!sources.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Aun no hay medios en la biblioteca.";
    els.libraryList.append(empty);
    return;
  }

  for (const source of sources.slice().reverse()) {
    const item = document.createElement("div");
    item.className = "library-item";
    item.draggable = true;
    item.dataset.sourceId = source.id;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "library-load";
    button.draggable = false;
    const duration = formatTime(sourceDuration(source));
    button.innerHTML = `<span class="library-thumb"></span><span class="library-meta"><strong></strong><span></span></span>`;
    button.querySelector(".library-thumb").style.backgroundImage = `url("${sourceThumbnailUrl(source)}")`;
    button.querySelector("strong").textContent = source.originalName;
    const kind = isImageSource(source) ? "Imagen" : "Video";
    button.querySelector(".library-meta span").textContent = `${duration} · ${kind} · ${source.metadata?.width || 0}x${source.metadata?.height || 0}`;
    button.title = "Anadir al principio de la timeline";
    button.addEventListener("click", () => addSourceToTimeline(source, { timelineStart: 0, track: 1 }));
    item.addEventListener("dragstart", (event) => {
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData("application/x-hyprcut-source", source.id);
      event.dataTransfer.setData("text/plain", source.id);
      item.classList.add("dragging");
    });
    item.addEventListener("dragend", () => item.classList.remove("dragging"));
    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "library-delete";
    deleteButton.textContent = "×";
    deleteButton.title = "Borrar de la biblioteca";
    deleteButton.addEventListener("click", async () => {
      await deleteLibrarySource(source.id);
    });
    item.append(button, deleteButton);
    els.libraryList.append(item);
  }
}

async function deleteLibrarySource(sourceId) {
  await apiJson(`/api/library/${encodeURIComponent(sourceId)}`, { method: "DELETE" });
  delete state.sources[sourceId];
  const hadClips = state.clips.some((clip) => clip.sourceId === sourceId);
  state.clips = state.clips.filter((clip) => clip.sourceId !== sourceId);
  if (state.source?.id === sourceId || hadClips) {
    if (state.clips.length) {
      const total = totalTimelineDuration();
      state.playhead = clamp(state.playhead, 0, total);
      const segment = segmentAtTimelineTime(state.playhead);
      state.selectedClipId = segment?.clip.id || state.clips[0]?.id || null;
      renderTimeline();
      seekTimeline(state.playhead, { render: false });
      setStatus("Medio eliminado de la biblioteca; sus clips se quitaron de la timeline.");
    } else {
      clearPreviewState("Medio eliminado de la biblioteca.");
    }
  }
  await loadLibrary();
}

function deleteClip(id = state.selectedClipId) {
  if (!id) return;
  const segment = segmentForClip(id);
  pushHistory();
  state.clips = state.clips.filter((clip) => clip.id !== id);
  state.selectedClipId = null;
  const nextTotal = totalTimelineDuration();
  state.playhead = clamp(segment?.timelineStart || state.playhead, 0, nextTotal);
  const nextSegment = segmentAtTimelineTime(state.playhead);
  if (nextSegment) state.selectedClipId = nextSegment.clip.id;
  setStatus(state.clips.length ? "Clip borrado." : "Timeline vacia.");
  if (!state.clips.length) {
    clearPreviewState("Timeline vacia.");
    return;
  }
  renderTimeline();
  seekTimeline(state.playhead, { render: false });
}

function duplicateSelectedClip() {
  const selected = selectedClip();
  if (!selected) return;
  pushHistory();
  const copy = {
    ...selected,
    id: newId(),
    label: `${selected.label} copia`,
    timelineStart: clipTimelineStart(selected) + clipDuration(selected),
  };
  state.clips.push(copy);
  state.selectedClipId = copy.id;
  const segment = segmentForClip(copy.id);
  state.playhead = segment?.timelineStart || state.playhead;
  setStatus("Clip duplicado.");
  renderTimeline();
  seekTimeline(state.playhead, { render: false });
}

function placeClip(clipId, timelineStart, track) {
  const clip = state.clips.find((item) => item.id === clipId);
  if (!clip) return;
  const nextStart = Math.max(0, Number(timelineStart) || 0);
  const nextTrack = clipTrack({ track });
  if (Math.abs(clipTimelineStart(clip) - nextStart) < 0.001 && clipTrack(clip) === nextTrack) return;
  pushHistory();
  clip.timelineStart = nextStart;
  clip.track = nextTrack;
  state.selectedClipId = clip.id;
  state.playhead = clip.timelineStart;
  renderTimeline();
  seekTimeline(state.playhead, { render: false });
}

function splitAtPlayhead() {
  if (!state.clips.length) throw new Error("No hay clips en la timeline.");
  const segment = segmentAtTimelineTime(state.playhead);
  if (!segment) throw new Error("No hay ningun clip bajo el playhead.");
  const offset = state.playhead - segment.timelineStart;
  const minGap = 0.06;
  if (offset <= minGap || segment.duration - offset <= minGap) {
    throw new Error("Mueve el playhead un poco hacia dentro del clip para cortar.");
  }

  const cutSourceTime = Number((segment.clip.start + offset).toFixed(3));
  pushHistory();
  const left = {
    ...segment.clip,
    end: cutSourceTime,
  };
  const right = {
    ...segment.clip,
    id: newId(),
    label: `${segment.clip.label} B`,
    start: cutSourceTime,
    timelineStart: Number((segment.timelineStart + offset).toFixed(3)),
  };
  state.clips.splice(segment.index, 1, left, right);
  state.selectedClipId = right.id;
  setStatus(`Corte creado en ${formatTime(state.playhead)}.`);
  renderTimeline();
  seekTimeline(state.playhead, { render: false });
}

function timelineWidth(total) {
  return Math.max(920, Math.ceil(total * 12 * state.zoom), state.clips.length * 72);
}

function timelineCanvasWidth(total) {
  return timelineWidth(total) + TRACK_LABEL_WIDTH;
}

function niceTickInterval(total) {
  const visibleTotal = total / state.zoom;
  if (visibleTotal <= 12) return 1;
  if (visibleTotal <= 30) return 2;
  if (visibleTotal <= 90) return 5;
  if (visibleTotal <= 240) return 10;
  if (visibleTotal <= 600) return 30;
  return 60;
}

function makeRuler(total) {
  const ruler = document.createElement("div");
  ruler.className = "timeline-ruler";
  const interval = niceTickInterval(total);
  for (let time = 0; time <= total + 0.001; time += interval) {
    const tick = document.createElement("div");
    tick.className = "timeline-tick";
    tick.style.left = `${(time / total) * 100}%`;
    tick.textContent = formatTime(time).slice(0, 5);
    ruler.append(tick);
  }
  return ruler;
}

function timelineTimeFromClientX(canvas, clientX, total) {
  const viewport = els.timeline.getBoundingClientRect();
  const rect = canvas.getBoundingClientRect();
  const contentLeft = rect.left + TRACK_LABEL_WIDTH;
  const contentRight = rect.right;
  const visibleLeft = Math.max(viewport.left, contentLeft);
  const visibleRight = Math.min(viewport.right, contentRight);
  const visibleClientX = clamp(clientX, visibleLeft, visibleRight);
  const contentWidth = Math.max(1, rect.width - TRACK_LABEL_WIDTH);
  const ratio = clamp((visibleClientX - contentLeft) / contentWidth, 0, 1);
  return ratio * total;
}

function autoScrollTimeline(clientX) {
  const rect = els.timeline.getBoundingClientRect();
  let step = 0;
  if (clientX > rect.right - EDGE_SCROLL_ZONE) {
    const pressure = clamp((clientX - (rect.right - EDGE_SCROLL_ZONE)) / EDGE_SCROLL_ZONE, 0, 1);
    step = Math.ceil(pressure * EDGE_SCROLL_MAX_STEP);
  } else if (clientX < rect.left + EDGE_SCROLL_ZONE) {
    const pressure = clamp(((rect.left + EDGE_SCROLL_ZONE) - clientX) / EDGE_SCROLL_ZONE, 0, 1);
    step = -Math.ceil(pressure * EDGE_SCROLL_MAX_STEP);
  }
  if (!step) return false;
  const before = els.timeline.scrollLeft;
  const maxScroll = Math.max(0, els.timeline.scrollWidth - els.timeline.clientWidth);
  els.timeline.scrollLeft = clamp(before + step, 0, maxScroll);
  return els.timeline.scrollLeft !== before;
}

function trackFromClientY(canvas, clientY) {
  const tracks = canvas.querySelector(".timeline-tracks");
  const rect = (tracks || canvas).getBoundingClientRect();
  const ratio = clamp((clientY - rect.top) / rect.height, 0, 0.999);
  return clamp(Math.floor(ratio * TRACK_COUNT), 0, TRACK_COUNT - 1);
}

function handleTimelineDragOver(event) {
  const types = Array.from(event.dataTransfer.types || []);
  if (
    types.includes("application/x-hyprcut-source") ||
    types.includes("application/x-hyprcut-clip") ||
    dataTransferHasFiles(event.dataTransfer)
  ) {
    event.preventDefault();
    autoScrollTimeline(event.clientX);
    event.dataTransfer.dropEffect = types.includes("application/x-hyprcut-clip") ? "move" : "copy";
  }
}

async function handleTimelineDrop(event, canvas, displayTotal) {
  const droppedFiles = importableFiles(event.dataTransfer.files);
  if (droppedFiles.length) {
    event.preventDefault();
    event.stopPropagation();
    const timelineStart = timelineTimeFromClientX(canvas, event.clientX, displayTotal);
    const track = trackFromClientY(canvas, event.clientY);
    await importMediaFiles(droppedFiles, { addToTimeline: true, timelineStart, track });
    return;
  }

  const sourceId = event.dataTransfer.getData("application/x-hyprcut-source");
  const clipId = event.dataTransfer.getData("application/x-hyprcut-clip");
  if (!sourceId && !clipId) return;
  event.preventDefault();
  event.stopPropagation();
  const timelineStart = timelineTimeFromClientX(canvas, event.clientX, displayTotal);
  const track = trackFromClientY(canvas, event.clientY);
  if (sourceId) {
    const source = sourceById(sourceId);
    if (source) addSourceToTimeline(source, { timelineStart, track });
    return;
  }
  placeClip(clipId, timelineStart, track);
}

function roundClipTime(value) {
  return Number(Math.max(0, value).toFixed(3));
}

function applyClipResize(clip, edge, pointerTime, baseline) {
  const source = sourceForClip(clip);
  const isImage = isImageSource(source);
  const originalDuration = Math.max(MIN_CLIP_DURATION, baseline.end - baseline.start);
  const originalTimelineEnd = baseline.timelineStart + originalDuration;

  if (edge === "right") {
    const sourceDuration = Number(source?.metadata?.duration || baseline.end);
    const maxTimelineEnd = isImage ? Number.MAX_SAFE_INTEGER : baseline.timelineStart + Math.max(0, sourceDuration - baseline.start);
    const nextTimelineEnd = clamp(pointerTime, baseline.timelineStart + MIN_CLIP_DURATION, maxTimelineEnd);
    clip.timelineStart = roundClipTime(baseline.timelineStart);
    clip.start = roundClipTime(isImage ? 0 : baseline.start);
    clip.end = roundClipTime((isImage ? 0 : baseline.start) + nextTimelineEnd - baseline.timelineStart);
    return;
  }

  const maxTimelineStart = originalTimelineEnd - MIN_CLIP_DURATION;
  if (isImage) {
    const nextTimelineStart = clamp(pointerTime, 0, maxTimelineStart);
    clip.timelineStart = roundClipTime(nextTimelineStart);
    clip.start = 0;
    clip.end = roundClipTime(originalTimelineEnd - nextTimelineStart);
    return;
  }

  const minTimelineStart = Math.max(0, baseline.timelineStart - baseline.start);
  const nextTimelineStart = clamp(pointerTime, minTimelineStart, maxTimelineStart);
  const delta = nextTimelineStart - baseline.timelineStart;
  clip.timelineStart = roundClipTime(nextTimelineStart);
  clip.start = roundClipTime(baseline.start + delta);
  clip.end = roundClipTime(baseline.end);
}

function startClipResize(event, clipId, edge, canvas) {
  const clip = state.clips.find((item) => item.id === clipId);
  if (!clip) return;
  event.preventDefault();
  event.stopPropagation();
  pausePreview();
  state.resizeClipId = clipId;
  state.selectedClipId = clipId;

  const baseline = {
    start: Number(clip.start) || 0,
    end: Number(clip.end) || MIN_CLIP_DURATION,
    timelineStart: clipTimelineStart(clip),
  };
  let pushedHistory = false;
  let changed = false;
  let displayTotal = visibleTimelineDuration();
  let activeCanvas = canvas;
  let activeNode = event.target.closest(".clip");

  const refreshPreview = () => {
    const nextDisplayTotal = visibleTimelineDuration();
    if (Math.abs(nextDisplayTotal - displayTotal) > 0.001) {
      displayTotal = nextDisplayTotal;
      renderTimeline();
      activeCanvas = els.timeline.querySelector(".timeline-canvas") || activeCanvas;
      activeNode = els.timeline.querySelector(`[data-id="${clipId}"]`);
      return;
    }
    const segment = segmentForClip(clipId);
    if (!segment || !activeNode) return;
    const contentWidth = timelineWidth(displayTotal);
    styleClipGeometry(activeNode, segment, displayTotal, contentWidth);
    activeNode.querySelector(".clip-duration").textContent = `${formatTime(segment.duration)} · ${formatTime(clip.start)}-${formatTime(clip.end)}`;
    updateTimelineSummary();
    updatePlayhead();
  };

  const handleMove = (moveEvent) => {
    moveEvent.preventDefault();
    autoScrollTimeline(moveEvent.clientX);
    const pointerTime = timelineTimeFromClientX(activeCanvas, moveEvent.clientX, displayTotal);
    const before = `${clip.timelineStart}:${clip.start}:${clip.end}`;
    if (!pushedHistory) {
      pushHistory();
      pushedHistory = true;
    }
    applyClipResize(clip, edge, pointerTime, baseline);
    const after = `${clip.timelineStart}:${clip.start}:${clip.end}`;
    if (before === after) return;
    changed = true;
    refreshPreview();
  };

  const stopResize = () => {
    window.removeEventListener("pointermove", handleMove);
    window.removeEventListener("pointerup", stopResize);
    window.removeEventListener("pointercancel", stopResize);
    state.resizeClipId = null;
    renderTimeline();
    if (changed) {
      state.playhead = clamp(state.playhead, 0, totalTimelineDuration());
      seekTimeline(state.playhead, { render: false });
      setStatus(`Duracion ajustada: ${formatTime(clipDuration(clip))}.`);
    }
  };

  window.addEventListener("pointermove", handleMove);
  window.addEventListener("pointerup", stopResize);
  window.addEventListener("pointercancel", stopResize);
}

function startTimelineScrub(event, canvas, total) {
  if (!total) return;
  event.preventDefault();
  event.stopPropagation();
  state.scrubbing = true;
  if (state.playingTimeline) {
    stopTimelinePlayback();
  }
  els.video.pause();
  canvas.classList.add("scrubbing");
  try {
    canvas.setPointerCapture?.(event.pointerId);
  } catch {
    // Synthetic pointer events used by tests may not own an active pointer.
  }
  let latestClientX = event.clientX;
  let scrollFrame = 0;
  seekTimeline(timelineTimeFromClientX(canvas, event.clientX, total), { render: false });

  const scrollWhileNearEdge = () => {
    if (!state.scrubbing) return;
    if (autoScrollTimeline(latestClientX)) {
      seekTimeline(timelineTimeFromClientX(canvas, latestClientX, total), { render: false });
    }
    scrollFrame = window.requestAnimationFrame(scrollWhileNearEdge);
  };
  scrollFrame = window.requestAnimationFrame(scrollWhileNearEdge);

  const handleMove = (moveEvent) => {
    if (!state.scrubbing) return;
    moveEvent.preventDefault();
    latestClientX = moveEvent.clientX;
    autoScrollTimeline(latestClientX);
    seekTimeline(timelineTimeFromClientX(canvas, moveEvent.clientX, total), { render: false });
  };

  const stopScrub = (upEvent) => {
    if (!state.scrubbing) return;
    state.scrubbing = false;
    canvas.classList.remove("scrubbing");
    window.cancelAnimationFrame(scrollFrame);
    try {
      canvas.releasePointerCapture?.(upEvent.pointerId);
    } catch {
      // Ignore when the pointer was not captured.
    }
    canvas.removeEventListener("pointermove", handleMove);
    canvas.removeEventListener("pointerup", stopScrub);
    canvas.removeEventListener("pointercancel", stopScrub);
    renderTimeline();
    updatePlayhead();
  };

  canvas.addEventListener("pointermove", handleMove);
  canvas.addEventListener("pointerup", stopScrub);
  canvas.addEventListener("pointercancel", stopScrub);
}

function renderClipThumbs(container, clip, pixelWidth) {
  container.replaceChildren();
  const source = sourceForClip(clip);
  const count = isImageSource(source) ? 1 : clamp(Math.ceil(pixelWidth / 180), 1, 48);
  const duration = clipDuration(clip);
  for (let index = 0; index < count; index += 1) {
    const thumb = document.createElement("span");
    thumb.className = "clip-thumb";
    const sourceTime = clip.start + (duration * (index + 0.5)) / count;
    thumb.style.backgroundImage = `url("${thumbnailUrl(clip, sourceTime)}")`;
    container.append(thumb);
  }
}

function renderClipWaveform(container, clip, pixelWidth) {
  container.replaceChildren();
  const source = sourceForClip(clip);
  if (!source?.metadata?.audio) {
    container.classList.add("no-audio");
    container.textContent = "Sin audio";
    return;
  }
  container.classList.remove("no-audio");
  container.style.backgroundImage = `url("${waveformUrl(clip, pixelWidth)}")`;
}

function changeZoom(nextZoom, options = {}) {
  const total = visibleTimelineDuration();
  if (!total) return;
  const next = clamp(nextZoom, 0.2, 8);
  if (next === state.zoom) return;
  let anchor = null;
  if (Number.isFinite(options.clientX)) {
    const rect = els.timeline.getBoundingClientRect();
    const cursorX = clamp(options.clientX - rect.left, 0, rect.width);
    const oldWidth = timelineWidth(total);
    anchor = {
      cursorX,
      time: clamp(((els.timeline.scrollLeft + cursorX - TRACK_LABEL_WIDTH) / oldWidth) * total, 0, total),
    };
  }
  state.zoom = next;
  setStatus(`Zoom timeline: ${Math.round(state.zoom * 100)}%.`);
  renderTimeline();
  if (anchor) {
    const newWidth = timelineWidth(total);
    const maxScroll = Math.max(0, els.timeline.scrollWidth - els.timeline.clientWidth);
    els.timeline.scrollLeft = clamp(TRACK_LABEL_WIDTH + (anchor.time / total) * newWidth - anchor.cursorX, 0, maxScroll);
  }
  updatePlayhead();
}

function handleTimelineWheel(event) {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  event.stopPropagation();
  const total = visibleTimelineDuration();
  if (!total) return;
  const factor = Math.exp(-event.deltaY * 0.002);
  changeZoom(state.zoom * factor, { clientX: event.clientX });
}

function updateTimelineSummary() {
  const total = totalTimelineDuration();
  const selected = selectedClip();
  els.clipCount.textContent = state.clips.length
    ? `${state.clips.length} ${state.clips.length === 1 ? "clip" : "clips"} · ${formatTime(total)}`
    : "Importa un medio para empezar";
  els.totalDuration.textContent = formatTime(total);
  els.duration.textContent = formatTime(total);

  const canEdit = state.clips.length > 0;
  els.exportButton.disabled = !canEdit;
  els.zoomOutButton.disabled = !canEdit;
  els.zoomFitButton.disabled = !canEdit;
  els.zoomInButton.disabled = !canEdit;
  els.zoomFitButton.textContent = `${Math.round(state.zoom * 100)}%`;
  els.duplicateButton.disabled = !selected;
  els.clearTimelineButton.disabled = !canEdit;
}

function styleClipGeometry(node, segment, displayTotal, contentWidth) {
  node.style.left = `${TRACK_LABEL_WIDTH + (segment.timelineStart / displayTotal) * contentWidth}px`;
  node.style.width = `${(segment.duration / displayTotal) * contentWidth}px`;
  node.style.top = `${(clipTrack(segment.clip) / TRACK_COUNT) * 100}%`;
  node.style.height = `${100 / TRACK_COUNT}%`;
}

function renderTimeline() {
  const total = totalTimelineDuration();
  const displayTotal = visibleTimelineDuration();
  els.timeline.replaceChildren();
  updateTimelineSummary();

  const contentWidth = timelineWidth(displayTotal);
  const canvas = document.createElement("div");
  canvas.className = "timeline-canvas";
  canvas.style.width = `${timelineCanvasWidth(displayTotal)}px`;
  canvas.append(makeRuler(displayTotal));

  const tracks = document.createElement("div");
  tracks.className = "timeline-tracks";
  canvas.append(tracks);

  for (let index = 0; index < TRACK_COUNT; index += 1) {
    const track = document.createElement("div");
    track.className = "timeline-track";
    track.style.top = `${(index / TRACK_COUNT) * 100}%`;
    track.style.height = `${100 / TRACK_COUNT}%`;
    track.dataset.track = String(index);
    const label = document.createElement("span");
    label.className = "track-label";
    label.textContent = `V${index + 1}`;
    track.append(label);
    tracks.append(track);
  }

  if (!state.clips.length || total <= 0) {
    const empty = document.createElement("div");
    empty.className = "timeline-empty";
    empty.textContent = "Arrastra videos o imagenes a una pista.";
    canvas.append(empty);
  }

  for (const segment of timelineSegments()) {
    const node = els.clipTemplate.content.firstElementChild.cloneNode(true);
    const clip = segment.clip;
    const source = sourceForClip(clip);
    const widthPx = Math.max(36, (segment.duration / displayTotal) * contentWidth);
    node.dataset.id = clip.id;
    node.classList.toggle("selected", clip.id === state.selectedClipId);
    node.classList.toggle("image-clip", isImageSource(source));
    styleClipGeometry(node, segment, displayTotal, contentWidth);
    node.querySelector(".clip-title").textContent = clip.label;
    node.querySelector(".clip-duration").textContent = `${formatTime(segment.duration)} · ${formatTime(clip.start)}-${formatTime(clip.end)}`;
    renderClipThumbs(node.querySelector(".clip-thumbs"), clip, widthPx);
    renderClipWaveform(node.querySelector(".clip-waveform"), clip, widthPx);

    for (const edge of ["left", "right"]) {
      const handle = document.createElement("span");
      handle.className = `clip-resize clip-resize-${edge}`;
      handle.draggable = false;
      handle.title = edge === "left" ? "Ajustar inicio" : "Ajustar final";
      handle.addEventListener("pointerdown", (resizeEvent) => startClipResize(resizeEvent, clip.id, edge, canvas));
      node.append(handle);
    }

    node.addEventListener("click", (event) => {
      if (event.target.closest(".clip-resize")) return;
      const rect = node.getBoundingClientRect();
      const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
      state.selectedClipId = clip.id;
      seekTimeline(segment.timelineStart + ratio * segment.duration);
      event.stopPropagation();
    });
    node.addEventListener("dragstart", (event) => {
      if (event.target.closest(".clip-resize")) {
        event.preventDefault();
        return;
      }
      state.dragClipId = clip.id;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("application/x-hyprcut-clip", clip.id);
      node.classList.add("dragging");
    });
    node.addEventListener("dragend", () => {
      state.dragClipId = null;
      node.classList.remove("dragging");
    });
    tracks.append(node);
  }

  const playhead = document.createElement("div");
  playhead.className = "playhead";
  playhead.innerHTML = "<span></span>";
  canvas.append(playhead);

  canvas.addEventListener("pointerdown", (event) => {
    if (event.target.closest(".clip") && !event.target.closest(".playhead")) return;
    startTimelineScrub(event, canvas, displayTotal);
  });
  canvas.addEventListener("dragover", handleTimelineDragOver);
  canvas.addEventListener("drop", (event) => {
    handleTimelineDrop(event, canvas, displayTotal).catch((error) => setStatus(error.message, true));
  });

  els.timeline.append(canvas);
  updatePlayhead();
}

function updatePlayhead() {
  const total = totalTimelineDuration();
  const displayTotal = visibleTimelineDuration();
  state.playhead = clamp(state.playhead, 0, total);
  els.currentTime.textContent = formatTime(state.playhead);
  els.duration.textContent = formatTime(total);
  const playhead = els.timeline.querySelector(".playhead");
  if (playhead && displayTotal > 0) {
    playhead.style.left = `${TRACK_LABEL_WIDTH + (state.playhead / displayTotal) * timelineWidth(displayTotal)}px`;
  }
  updatePreviewTransform();
}

function seekTimeline(time, options = {}) {
  const total = totalTimelineDuration();
  state.playhead = clamp(time, 0, total);
  const segment = segmentAtTimelineTime(state.playhead);
  if (segment) {
    state.selectedClipId = segment.clip.id;
    const sourceTime = segment.clip.start + (state.playhead - segment.timelineStart);
    seekVideoToSourceTime(segment.clip.sourceId, sourceTime, { play: Boolean(options.play) });
  }
  if (options.render !== false) renderTimeline();
  updatePlayhead();
}

function stopTimelinePlayback() {
  state.playingTimeline = false;
  cancelStillPlayback();
}

function pausePreview() {
  state.playingTimeline = false;
  pauseVideoElement();
  cancelStillPlayback();
}

function startStillTimelinePlayback() {
  cancelStillPlayback();
  const startedAt = performance.now();
  const startedFrom = state.playhead;
  const tick = (timestamp) => {
    if (!state.playingTimeline) return;
    const total = totalTimelineDuration();
    state.playhead = clamp(startedFrom + (timestamp - startedAt) / 1000, 0, total);
    const segment = segmentAtTimelineTime(state.playhead);
    updatePlayhead();
    if (!segment || state.playhead >= total - 0.02) {
      state.playhead = total;
      stopTimelinePlayback();
      updatePlayhead();
      renderTimeline();
      return;
    }

    const source = sourceForClip(segment.clip);
    if (!isImageSource(source)) {
      state.selectedClipId = segment.clip.id;
      cancelStillPlayback();
      seekVideoToSourceTime(segment.clip.sourceId, segment.clip.start + (state.playhead - segment.timelineStart), {
        play: true,
      });
      renderTimeline();
      return;
    }

    state.selectedClipId = segment.clip.id;
    setPreviewSource(source);
    state.stillPlaybackFrame = window.requestAnimationFrame(tick);
  };
  state.stillPlaybackFrame = window.requestAnimationFrame(tick);
}

async function playTimeline() {
  if (!state.clips.length) return;
  if (state.playingTimeline) {
    pausePreview();
    return;
  }
  if (state.playhead >= totalTimelineDuration() - 0.02) {
    seekTimeline(0);
  }
  const segment = segmentAtTimelineTime(state.playhead);
  if (!segment) return;
  state.selectedClipId = segment.clip.id;
  state.playingTimeline = true;
  seekTimeline(state.playhead, { render: false, play: !isImageSource(sourceForClip(segment.clip)) });
  if (isImageSource(sourceForClip(segment.clip))) {
    startStillTimelinePlayback();
  }
  renderTimeline();
}

function handleVideoTimeUpdate() {
  const total = totalTimelineDuration();
  const segment = segmentAtTimelineTime(state.playhead);
  if (!segment) {
    updatePlayhead();
    return;
  }

  if (state.playingTimeline) {
    if (state.source?.id !== segment.clip.sourceId) {
      const sourceTime = segment.clip.start + (state.playhead - segment.timelineStart);
      seekVideoToSourceTime(segment.clip.sourceId, sourceTime, { play: true });
      return;
    }
    if (els.video.currentTime >= segment.clip.end - 0.025) {
      const next = timelineSegments()[segment.index + 1];
      if (!next) {
        state.playhead = total;
        els.video.pause();
        stopTimelinePlayback();
        updatePlayhead();
        return;
      }
      state.playhead = next.timelineStart;
      state.selectedClipId = next.clip.id;
      const nextSource = sourceForClip(next.clip);
      seekVideoToSourceTime(next.clip.sourceId, next.clip.start, { play: !isImageSource(nextSource) });
      if (isImageSource(nextSource)) {
        startStillTimelinePlayback();
      }
      renderTimeline();
      return;
    }
    state.playhead = segment.timelineStart + (els.video.currentTime - segment.clip.start);
    updatePlayhead();
    return;
  }

  const selectedSegment = segmentForClip(state.selectedClipId) || segment;
  if (selectedSegment) {
    const clip = selectedSegment.clip;
    if (state.source?.id !== clip.sourceId) return;
    if (els.video.currentTime >= clip.end - 0.025 && !els.video.paused) {
      els.video.pause();
      els.video.currentTime = clip.end;
    }
    if (els.video.currentTime >= clip.start && els.video.currentTime <= clip.end) {
      state.playhead = selectedSegment.timelineStart + (els.video.currentTime - clip.start);
      updatePlayhead();
    }
  }
}

async function startExport() {
  if (!state.clips.length) throw new Error("La timeline esta vacia.");
  els.exportButton.disabled = true;
  els.downloadLink.hidden = true;
  resetExportProgress();
  setStatus("Enviando exportacion...");
  const payload = await apiJson("/api/export", {
    method: "POST",
    body: JSON.stringify({
      clips: state.clips,
      outputName: els.outputName.value || "hyprcut-export.mp4",
    }),
  });
  state.activeJob = payload.job;
  updateExportProgress(payload.job.progress);
  pollJob(payload.job.id);
}

async function pollJob(jobId) {
  try {
    const payload = await apiJson(`/api/jobs/${jobId}`);
    const job = payload.job;
    state.activeJob = job;
    setStatus(job.message || job.status);
    updateExportProgress(job.progress);
    if (job.status === "done") {
      els.exportButton.disabled = false;
      els.downloadLink.href = job.output.url;
      els.downloadLink.download = job.output.name;
      els.downloadLink.hidden = false;
      setStatus(`Exportado: ${job.output.name}`);
      return;
    }
    if (job.status === "error") {
      els.exportButton.disabled = false;
      updateExportProgress(job.progress);
      setStatus(job.error || job.message || "Error exportando.", true);
      return;
    }
    window.setTimeout(() => pollJob(jobId), 900);
  } catch (error) {
    els.exportButton.disabled = false;
    setStatus(error.message, true);
  }
}

function handleDocumentDragOver(event) {
  if (!dataTransferHasFiles(event.dataTransfer)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
}

function handleDocumentDrop(event) {
  if (!dataTransferHasFiles(event.dataTransfer)) return;
  event.preventDefault();
  const droppedFiles = importableFiles(event.dataTransfer.files);
  if (!droppedFiles.length) {
    setStatus("No hay videos o imagenes compatibles para importar.", true);
    return;
  }
  importMediaFiles(droppedFiles).catch((error) => setStatus(error.message, true));
}

function bindEvents() {
  els.fileInput.addEventListener("change", async () => {
    try {
      await importMediaFiles(els.fileInput.files);
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      els.fileInput.value = "";
    }
  });
  window.addEventListener("dragover", handleDocumentDragOver);
  window.addEventListener("drop", handleDocumentDrop);
  window.addEventListener("resize", updatePreviewTransform);
  els.previewTransform.addEventListener("pointerdown", startPreviewTransform);
  els.video.addEventListener("click", () => playTimeline().catch((error) => setStatus(error.message, true)));
  els.imagePreview.addEventListener("click", () => playTimeline().catch((error) => setStatus(error.message, true)));
  els.zoomOutButton.addEventListener("click", () => changeZoom(state.zoom / 1.35));
  els.zoomFitButton.addEventListener("click", () => changeZoom(1));
  els.zoomInButton.addEventListener("click", () => changeZoom(state.zoom * 1.35));
  els.timeline.addEventListener("wheel", handleTimelineWheel, { passive: false });
  els.duplicateButton.addEventListener("click", duplicateSelectedClip);
  els.clearTimelineButton.addEventListener("click", () => {
    pushHistory();
    clearPreviewState("Timeline vacia.");
  });
  els.exportButton.addEventListener("click", () =>
    startExport().catch((error) => {
      els.exportButton.disabled = false;
      setStatus(error.message, true);
    }),
  );
  els.video.addEventListener("loadedmetadata", () => {
    const pending = state.pendingSeek;
    if (pending && state.source?.id === pending.sourceId) {
      state.pendingSeek = null;
      els.video.currentTime = pending.time;
      if (pending.play) playPreviewAfterSeek();
    }
    updatePlayhead();
  });
  els.video.addEventListener("timeupdate", handleVideoTimeUpdate);
  els.video.addEventListener("pause", () => {
    if (state.suppressVideoPause) return;
    if (state.playingTimeline && state.playhead < totalTimelineDuration() - 0.02) {
      stopTimelinePlayback();
    }
  });
  window.addEventListener("keydown", (event) => {
    const targetIsInput = event.target instanceof HTMLInputElement;
    if ((event.ctrlKey || event.metaKey) && event.code === "KeyZ" && !targetIsInput) {
      event.preventDefault();
      if (event.shiftKey) {
        redoProject();
      } else {
        undoProject();
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.code === "KeyY" && !targetIsInput) {
      event.preventDefault();
      redoProject();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.code === "KeyB") {
      event.preventDefault();
      try {
        splitAtPlayhead();
      } catch (error) {
        setStatus(error.message, true);
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && ["Equal", "NumpadAdd"].includes(event.code)) {
      event.preventDefault();
      changeZoom(state.zoom * 1.35);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && ["Minus", "NumpadSubtract"].includes(event.code)) {
      event.preventDefault();
      changeZoom(state.zoom / 1.35);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.code === "Digit0") {
      event.preventDefault();
      changeZoom(1);
      return;
    }
    if (targetIsInput) return;
    if (event.code === "Delete" || event.code === "Backspace") {
      deleteClip();
    } else if (event.code === "Space") {
      event.preventDefault();
      playTimeline().catch((error) => setStatus(error.message, true));
    }
  });
}

async function init() {
  bindEvents();
  renderTimeline();
  try {
    await loadLibrary();
    const health = await apiJson("/api/health");
    if (!health.ffmpeg || !health.ffprobe) {
      setStatus("Falta ffmpeg o ffprobe en el sistema.", true);
    }
  } catch (error) {
    setStatus(error.message, true);
  }
}

init();
