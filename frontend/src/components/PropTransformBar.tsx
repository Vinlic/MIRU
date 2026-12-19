import { Box, Move3d, Rotate3d, RotateCcw, Scaling, X } from 'lucide-react';
import type { PropTransformMode } from '../avatar/AvatarEngine';

interface PropTransformBarProps {
  title: string;
  mode: PropTransformMode;
  onModeChange: (mode: PropTransformMode) => void;
  onReset: () => void;
  onClose: () => void;
}

const MODES: { id: PropTransformMode; label: string; hint: string; icon: typeof Move3d }[] = [
  {
    id: 'translate',
    label: '移动',
    hint: '直接按住道具拖动，或拖彩色箭头移动（绿色箭头上下抬高）',
    icon: Move3d,
  },
  {
    id: 'rotate',
    label: '旋转',
    hint: '拖动彩色圆环旋转道具方向',
    icon: Rotate3d,
  },
  {
    id: 'scale',
    label: '缩放',
    hint: '拖动彩色方块放大 / 缩小（自动等比缩放）',
    icon: Scaling,
  },
];

export function PropTransformBar({ title, mode, onModeChange, onReset, onClose }: PropTransformBarProps) {
  const active = MODES.find((m) => m.id === mode) || MODES[0];
  return (
    <div className="prop-gizmo-bar" role="toolbar" aria-label="道具操控">
      <div className="prop-gizmo-bar__row">
        <div className="prop-gizmo-bar__title" title="已选中的道具">
          <Box size={14} />
          <b>{title}</b>
          <span>已选中</span>
        </div>
        <div className="prop-gizmo-bar__modes" role="group" aria-label="操控模式">
          {MODES.map((m) => {
            const Icon = m.icon;
            return (
              <button
                key={m.id}
                type="button"
                className={`prop-gizmo-mode ${mode === m.id ? 'is-active' : ''}`}
                aria-pressed={mode === m.id}
                title={m.hint}
                onClick={() => onModeChange(m.id)}
              >
                <Icon size={14} />
                {m.label}
              </button>
            );
          })}
        </div>
        <div className="prop-gizmo-bar__extra">
          <button
            type="button"
            className="prop-gizmo-mini"
            title="旋转归零并把大小恢复为 1（位置不变）"
            onClick={onReset}
          >
            <RotateCcw size={12} />
            复位
          </button>
          <button type="button" className="prop-gizmo-mini" title="取消选择（Esc）" onClick={onClose}>
            <X size={13} />
            取消
          </button>
        </div>
      </div>
      <div className="prop-gizmo-bar__hint">{active.hint} · 点击空白处取消选择</div>
    </div>
  );
}
