import { Camera, Eye, LoaderCircle, MonitorUp, MonitorX, Video, VideoOff } from 'lucide-react';
import type { CameraController } from '../lib/useCamera';
import type { HandTrackingStatus } from '../lib/useHandTracking';
import type { ScreenShareController } from '../lib/useScreenShare';

interface CameraPanelProps {
  camera: CameraController;
  screen: ScreenShareController;
  autoVision: boolean;
  onAutoVisionChange: (value: boolean) => void;
  onLook: () => void;
  busy: boolean;
  characterName: string;
  handsEnabled: boolean;
  handsStatus: HandTrackingStatus;
  handsCount: number;
  handsError: string | null;
  onHandsChange: (value: boolean) => void;
}

function handsHint(
  enabled: boolean,
  status: HandTrackingStatus,
  count: number,
  error: string | null,
): string {
  if (!enabled) return '伸手触摸角色';
  if (status === 'waiting') return '等待摄像头开启…';
  if (status === 'loading') return '加载手部模型…';
  if (status === 'error') return error || '手部模型加载失败';
  if (status === 'ready') return count > 0 ? `已追踪 ${count} 只手` : '把手伸到镜头前…';
  return '伸手触摸角色';
}

export function CameraPanel({
  camera,
  screen,
  autoVision,
  onAutoVisionChange,
  onLook,
  busy,
  characterName,
  handsEnabled,
  handsStatus,
  handsCount,
  handsError,
  onHandsChange,
}: CameraPanelProps) {
  const camOn = camera.active;
  const scrOn = screen.active;
  const both = camOn && scrOn;
  const visionOn = camOn || scrOn;
  const starting = camera.starting || screen.starting;
  const ready = visionOn && !starting;
  const errors = [camera.error, screen.error].filter(Boolean) as string[];
  const stateLabel = both ? 'LIVE ×2' : camOn ? 'LIVE' : scrOn ? 'SCREEN' : 'OFF';

  const toggleScreen = () => {
    if (scrOn) screen.stop();
    else void screen.start();
  };

  let lookTitle = '把当前画面发给她';
  if (!ready) lookTitle = '请先开启摄像头或屏幕分享';
  else if (busy) lookTitle = '等她说完，或者点击麦克风打断';
  else if (both) lookTitle = '把摄像头 + 屏幕分享（拼成一张图）发给她';
  else if (scrOn) lookTitle = '把屏幕分享画面发给她';

  return (
    <aside className="panel camera-panel" aria-label="摄像头、屏幕分享与视觉">
      <div className="panel__head">
        <span className="panel__eyebrow">
          <Camera size={13} />
          LIVE VISION
        </span>
        <span className={`cam-state ${visionOn ? 'is-on' : ''}`}>
          <i />
          {stateLabel}
        </span>
      </div>

      <div
        className={`cam-view ${visionOn ? 'is-on' : ''} ${camOn ? 'is-cam-on' : ''} ${scrOn ? 'is-screen-on' : ''} ${both ? 'is-split' : ''}`}
      >
        <video
          ref={camera.videoRef}
          className="cam-video cam-video--camera"
          autoPlay
          playsInline
          muted
          aria-label="摄像头实时画面预览"
        />
        <video
          ref={screen.videoRef}
          className="cam-video cam-video--screen"
          autoPlay
          playsInline
          muted
          aria-label="屏幕分享实时预览"
        />
        {visionOn && (
          <>
            <span className="cam-corner cam-corner--tl" />
            <span className="cam-corner cam-corner--tr" />
            <span className="cam-corner cam-corner--bl" />
            <span className="cam-corner cam-corner--br" />
            <span className="cam-live">
              <i />
              {both ? 'CAM + SCREEN' : camOn ? 'LIVE' : 'SCREEN'}
            </span>
            {both ? (
              <div className="cam-split-labels">
                <span>摄像头</span>
                <span>屏幕分享</span>
              </div>
            ) : (
              <span className="cam-caption">{camOn ? 'CAM 01 · 本地画面' : 'SCREEN · 屏幕分享'}</span>
            )}
          </>
        )}
        {!visionOn && (
          <div className="cam-empty">
            <div className="cam-empty__icon">
              <Camera size={22} />
            </div>
            <p>{errors[0] || '开启摄像头或共享屏幕，让她看见此刻的你'}</p>
            <div className="cam-empty__actions">
              <button
                type="button"
                className="btn-soft cam-enable"
                onClick={() => void camera.start()}
                disabled={camera.starting}
              >
                {camera.starting ? (
                  <>
                    <LoaderCircle size={14} className="spin" /> 打开中…
                  </>
                ) : (
                  <>
                    <Video size={14} /> 开启摄像头
                  </>
                )}
              </button>
              <button
                type="button"
                className="btn-soft cam-enable"
                onClick={() => void screen.start()}
                disabled={screen.starting}
              >
                {screen.starting ? (
                  <>
                    <LoaderCircle size={14} className="spin" /> 打开中…
                  </>
                ) : (
                  <>
                    <MonitorUp size={14} /> 共享屏幕
                  </>
                )}
              </button>
            </div>
          </div>
        )}
        {visionOn && starting && (
          <div className="cam-starting">
            <LoaderCircle size={16} className="spin" /> 正在打开画面…
          </div>
        )}
      </div>

      {visionOn && errors.length > 0 && <p className="cam-error">{errors.join(' · ')}</p>}
      <div className="cam-actions">
        <button
          type="button"
          className="btn-primary cam-look"
          onClick={onLook}
          disabled={!ready || busy}
          title={lookTitle}
        >
          <Eye size={15} />
          让{characterName}看看你
        </button>
        <button
          type="button"
          className="icon-btn cam-power"
          onClick={() => (camOn ? camera.stop() : void camera.start())}
          title={camOn ? '关闭摄像头' : '开启摄像头'}
          aria-label={camOn ? '关闭摄像头' : '开启摄像头'}
        >
          {camOn ? <VideoOff size={16} /> : <Video size={16} />}
        </button>
        <button
          type="button"
          className={`icon-btn cam-power ${scrOn ? 'is-screen-on' : ''}`}
          onClick={toggleScreen}
          title={
            scrOn
              ? '停止屏幕分享'
              : '共享屏幕：可只共享屏幕，或与摄像头同时开启（自动左右拼成一张图）'
          }
          aria-label={scrOn ? '停止屏幕分享' : '开启屏幕分享'}
        >
          {scrOn ? <MonitorX size={16} /> : <MonitorUp size={16} />}
        </button>
      </div>

      <label className={`cam-auto ${autoVision ? 'is-on' : ''}`}>
        <span className="cam-auto__text">
          <b>每条消息附带画面</b>
          <em>仅本机处理</em>
        </span>
        <input
          type="checkbox"
          checked={autoVision}
          onChange={(e) => onAutoVisionChange(e.target.checked)}
        />
        <i className="switch" aria-hidden="true" />
      </label>

      <label
        className={`cam-auto cam-hands ${handsEnabled ? 'is-on' : ''}`}
        title="开启后把双手伸到镜头前，虚拟双手会进入画面，摸头、戳脸、牵手都会让她做出反应"
      >
        <span className="cam-auto__text">
          <b>手部互动</b>
          <em className={handsStatus === 'error' ? 'is-error' : ''}>
            {handsEnabled && handsStatus === 'ready' && handsCount > 0 && <i className="hands-live-dot" />}
            {handsHint(handsEnabled, handsStatus, handsCount, handsError)}
          </em>
        </span>
        <input
          type="checkbox"
          checked={handsEnabled}
          onChange={(e) => onHandsChange(e.target.checked)}
        />
        <i className="switch" aria-hidden="true" />
      </label>
    </aside>
  );
}
