import { Activity, ArrowRight, Eye, Mic, ShieldCheck } from 'lucide-react';
import type { CharacterInfo } from '../types';
import { BiliLogo } from './TopBar';
import { IntroAvatarPreview } from './IntroAvatarPreview';

interface IntroOverlayProps {
  visible: boolean;
  entering: boolean;
  onEnter: () => void;
  character: CharacterInfo | null;
}

export function IntroOverlay({ visible, entering, onEnter, character }: IntroOverlayProps) {
  if (!visible) return null;
  const name = character?.name || '诗乃';
  const latin = character?.latin || 'Shino';

  return (
    <div className="intro" role="dialog" aria-modal="true" aria-label="进入镜语">
      <div className="intro__orb intro__orb--a" />
      <div className="intro__orb intro__orb--b" />
      <div className="intro__orb intro__orb--c" />
      <div className="intro__grain" />

      <div className="intro__frame">
        <div className="intro__top">
          <div className="intro__brand">
            <BiliLogo />
            <div>
              <b>MIRU</b>
              <span>镜语</span>
            </div>
          </div>
          <div className="intro__top-right">
            <ShieldCheck size={14} />
            本地运行 · 私密对话 · 数据不出本机
          </div>
        </div>

        <div className="intro__main">
          <div className="intro__copy">
            <span className="intro__eyebrow">A QUIET ROOM FOR TWO · 只属于你们的空间</span>
            <h1>
              在屏幕这一端，
              <br />
              <em>遇见她。</em>
            </h1>
            <p className="intro__lede">
              她看得见你的神情，听得懂你的语气，也会用自己的表情、声音和动作回应你。
              全程运行在你的 Mac 上——画面与声音，都不会离开这台电脑。
            </p>

            <div className="intro__chips">
              <span>
                <Eye size={14} /> 摄像头视觉
              </span>
              <span>
                <Mic size={14} /> 本地实时语音
              </span>
              <span>
                <Activity size={14} /> 3D 肢体驱动
              </span>
            </div>

            <div className="intro__actions">
              <button type="button" className="intro__enter" onClick={onEnter} disabled={entering}>
                <span>{entering ? '正在进入…' : '进入镜语'}</span>
                <i>
                  <ArrowRight size={18} />
                </i>
              </button>
              <span className="intro__fine">
                进入后开启声音播放
                <br />
                摄像头与麦克风只在你点击时请求授权
              </span>
            </div>
          </div>

          <div className="intro__side">
            <IntroAvatarPreview
              modelUrl={character?.model || '/models/shino.vrm'}
              profileUrl={character?.cloth_profile}
              characterName={name}
              latin={latin}
            />
            <div className="intro__char">
              <b>{name}</b>
              <span>{latin}</span>
              <em>{character?.tagline || '温柔 · 细腻 · 小俏皮'}</em>
            </div>

          </div>
        </div>

        <div className="intro__foot">
          <span>SHINO · VICTORIA · VITA · VIVI</span>
          <span>CC0 VRM AVATARS · QWEN4 · QWEN3-TTS · WHISPER · ALL LOCAL</span>
        </div>
      </div>
    </div>
  );
}
