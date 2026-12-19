import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Film,
  Loader2,
  Play,
  Plus,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import * as api from '../lib/api';
import type {
  PropAnimation,
  PropCatalog,
  PropInstance,
  PropItem,
  ToastItem,
} from '../types';

interface PropPanelProps {
  open: boolean;
  onClose: () => void;
  catalog: PropCatalog;
  onCatalog: (catalog: PropCatalog) => void;
  onToast: (tone: ToastItem['tone'], title: string, detail?: string) => void;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function fmtNum(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return '0';
  return String(Math.round(v * 10 ** digits) / 10 ** digits);
}

function fmtVec(v: number[] | undefined): string {
  if (!Array.isArray(v)) return '[0, 0, 0]';
  return `[${fmtNum(Number(v[0]) || 0)}, ${fmtNum(Number(v[1]) || 0)}, ${fmtNum(Number(v[2]) || 0)}]`;
}

function fileSize(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const DEFAULT_SLOTS: [number, number, number][] = [
  [0.75, 0, 0.2],
  [-0.75, 0, 0.2],
  [0.75, 0, -0.45],
  [-0.75, 0, -0.45],
  [0, 0, 0.55],
  [0, 0, -0.65],
];

function nextInstanceId(): string {
  return `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function PropPanel({ open, onClose, catalog, onCatalog, onToast }: PropPanelProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setFormError(null);
      setBusy(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  const animsByInstance = useMemo(() => {
    const map = new Map<string, PropAnimation[]>();
    for (const a of catalog.animations) {
      const list = map.get(a.prop) || [];
      list.push(a);
      map.set(a.prop, list);
    }
    return map;
  }, [catalog.animations]);

  if (!open) return null;

  const applyAndToast = (next: PropCatalog, tone: ToastItem['tone'], msg: string, detail?: string) => {
    onCatalog(next);
    onToast(tone, msg, detail);
  };

  const run = async (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      onToast('error', '道具操作失败', errText(e));
    } finally {
      setBusy(null);
    }
  };

  const handleUpload = () => {
    setFormError(null);
    const t = title.trim();
    const d = description.trim();
    if (!file) {
      setFormError('请先选择一个模型文件（.stl / .obj / .glb / .gltf）');
      return;
    }
    if (!t) {
      setFormError('请填写道具标题');
      return;
    }
    if (!d) {
      setFormError('请填写道具描述');
      return;
    }
    void run('upload', async () => {
      const { catalog: next } = await api.uploadProp(file, t, d);
      onCatalog(next);
      setTitle('');
      setDescription('');
      setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      onToast('success', `已导入道具「${t}」`, '现在可以把它添加到画面里了');
    });
  };

  const saveScene = async (instances: PropInstance[], animations: PropAnimation[], toastMsg?: string) => {
    const next = await api.savePropScene({ instances, animations });
    onCatalog(next);
    if (toastMsg) onToast('success', toastMsg);
  };

  const handleAddToScene = (item: PropItem) => {
    void run(`add:${item.id}`, async () => {
      const n = catalog.instances.length;
      const slot = DEFAULT_SLOTS[n % DEFAULT_SLOTS.length];
      const layer = Math.floor(n / DEFAULT_SLOTS.length);
      const position: [number, number, number] = [
        Math.max(-1.6, Math.min(1.6, slot[0] + (layer % 2 ? 0.18 : -0.18) * (layer > 0 ? 1 : 0))),
        slot[1],
        Math.max(-1.0, Math.min(1.0, slot[2] + layer * 0.14)),
      ];
      const inst: PropInstance = {
        id: nextInstanceId(),
        prop_id: item.id,
        title: item.title,
        description: item.description,
        url: item.url,
        ext: item.ext,
        position,
        rotation: [0, 0, 0],
        scale: 1,
        visible: true,
        playing: null,
        play_token: 0,
      };
      await saveScene([...catalog.instances, inst], catalog.animations, `已把「${item.title}」添加到画面`);
    });
  };

  const handleRemoveInstance = (inst: PropInstance) => {
    void run(`rm:${inst.id}`, async () => {
      const instances = catalog.instances.filter((i) => i.id !== inst.id);
      const animations = catalog.animations.filter((a) => a.prop !== inst.id);
      await saveScene(instances, animations, `已从画面移除「${inst.title}」`);
    });
  };

  const handlePlayAnimation = (inst: PropInstance, anim: PropAnimation) => {
    void run(`play:${anim.id}`, async () => {
      const instances = catalog.instances.map((i) =>
        i.id === inst.id
          ? { ...i, playing: anim.id, play_token: (i.play_token || 0) + 1 }
          : i,
      );
      await saveScene(instances, catalog.animations);
    });
  };

  const handleStopAnimation = (inst: PropInstance) => {
    void run(`stop:${inst.id}`, async () => {
      const instances = catalog.instances.map((i) =>
        i.id === inst.id ? { ...i, playing: null } : i,
      );
      await saveScene(instances, catalog.animations);
    });
  };

  const handleDeleteAnimation = (anim: PropAnimation) => {
    void run(`delanim:${anim.id}`, async () => {
      const animations = catalog.animations.filter((a) => a.id !== anim.id);
      const instances = catalog.instances.map((i) =>
        i.playing === anim.id ? { ...i, playing: null } : i,
      );
      await saveScene(instances, animations, `已删除动画「${anim.name}」`);
    });
  };

  const handleDeleteProp = (item: PropItem) => {
    const used = catalog.instances.some((i) => i.prop_id === item.id);
    const ok = window.confirm(
      used
        ? `确定删除道具「${item.title}」吗？它已添加到画面，删除后会同时从画面移除并清理相关动画。`
        : `确定删除道具「${item.title}」吗？`,
    );
    if (!ok) return;
    void run(`del:${item.id}`, async () => {
      const next = await api.deleteProp(item.id);
      applyAndToast(next, 'success', `已删除道具「${item.title}」`);
    });
  };

  return (
    <div className="modal-backdrop prop-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal prop-modal" role="dialog" aria-modal="true" aria-label="舞台道具">
        <div className="modal__head">
          <div>
            <span className="panel__eyebrow">STAGE PROPS · 舞台道具</span>
            <h2>道具库与动画序列</h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} disabled={!!busy} aria-label="关闭道具面板">
            <X size={18} />
          </button>
        </div>

        <div className="modal__body prop-body">
          <section className="prop-section">
            <div className="prop-section__head">
              <div>
                <h3>导入道具</h3>
                <p>上传通用 3D 模型（支持 STL / OBJ / GLB / glTF），标题和描述必填；它们会作为舞台道具呈现，TA 也能在对话里看到并操控。</p>
              </div>
            </div>
            <div className="form-row">
              <label className="form-field">
                <span>标题（必填）</span>
                <input
                  type="text"
                  value={title}
                  maxLength={40}
                  placeholder="例如：小木马"
                  onChange={(e) => setTitle(e.target.value)}
                  disabled={busy === 'upload'}
                />
              </label>
              <label className="form-field form-field--wide">
                <span>描述（必填）</span>
                <input
                  type="text"
                  value={description}
                  maxLength={500}
                  placeholder="例如：一只可以来回摇摆的木质小马玩具"
                  onChange={(e) => setDescription(e.target.value)}
                  disabled={busy === 'upload'}
                />
              </label>
            </div>
            <div className="prop-upload-row">
              <label className={`import-file prop-file ${file ? 'has-file' : ''}`}>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".stl,.obj,.glb,.gltf"
                  onChange={(e) => {
                    setFormError(null);
                    setFile(e.target.files?.[0] || null);
                  }}
                  disabled={busy === 'upload'}
                />
                <Upload size={18} />
                <div>
                  <b>{file ? file.name : '选择模型文件（.stl / .obj / .glb / .gltf）'}</b>
                  <em>{file ? `${fileSize(file.size)} · 点击可更换` : '最大 100 MB，文件只保存在本机 data/props'}</em>
                </div>
              </label>
              <button
                type="button"
                className="btn-primary prop-upload-btn"
                onClick={handleUpload}
                disabled={busy === 'upload'}
              >
                {busy === 'upload' ? <Loader2 size={15} className="is-spinning" /> : <Upload size={15} />}
                {busy === 'upload' ? '正在导入…' : '导入道具'}
              </button>
            </div>
            {formError && (
              <div className="char-editor__error" role="alert">
                {formError}
              </div>
            )}
          </section>

          <section className="prop-section">
            <div className="prop-section__head">
              <div>
                <h3>
                  道具库 <em>{catalog.props.length}</em>
                </h3>
                <p>{catalog.props.length > 0 ? '点击「添加到画面」把道具摆到 3D 舞台上。' : '道具库目前是空的。'}</p>
              </div>
            </div>
            {catalog.props.length === 0 ? (
              <div className="prop-empty">
                <Box size={22} />
                <span>还没有道具，先在上方导入一个 STL 等通用模型吧。</span>
              </div>
            ) : (
              <div className="prop-list">
                {catalog.props.map((item) => {
                  const placedCount = catalog.instances.filter((i) => i.prop_id === item.id).length;
                  return (
                    <div key={item.id} className="prop-item">
                      <div className="prop-item__icon">
                        <Box size={18} />
                      </div>
                      <div className="prop-item__main">
                        <div className="prop-item__title">
                          <b>{item.title}</b>
                          <span className="prop-tag">{item.ext.toUpperCase()}</span>
                          {placedCount > 0 && <span className="prop-tag prop-tag--on">画面中 ×{placedCount}</span>}
                        </div>
                        <p>{item.description}</p>
                        <em>
                          {item.filename} · {fileSize(item.size)}
                        </em>
                      </div>
                      <div className="prop-item__actions">
                        <button
                          type="button"
                          className="btn-soft prop-btn"
                          onClick={() => handleAddToScene(item)}
                          disabled={!!busy}
                        >
                          {busy === `add:${item.id}` ? <Loader2 size={14} className="is-spinning" /> : <Plus size={14} />}
                          添加到画面
                        </button>
                        <button
                          type="button"
                          className="icon-btn prop-icon-danger"
                          title="删除道具"
                          aria-label={`删除道具 ${item.title}`}
                          onClick={() => handleDeleteProp(item)}
                          disabled={!!busy}
                        >
                          {busy === `del:${item.id}` ? <Loader2 size={14} className="is-spinning" /> : <Trash2 size={15} />}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="prop-section">
            <div className="prop-section__head">
              <div>
                <h3>
                  画面中的道具 <em>{catalog.instances.length}</em>
                </h3>
                <p>道具会出现在 3D 舞台画面里并随消息一起被看到。道具的位置 / 方向 / 大小由你在舞台上点击拖动调整；也可以在对话里让 TA 用 prop_control 工具从当前位置编写/修改/删除动画并播放。</p>
              </div>
            </div>
            {catalog.instances.length === 0 ? (
              <div className="prop-empty">
                <Film size={22} />
                <span>画面里还没有道具。把道具库里的模型添加到画面后，就可以为她编排动画了。</span>
              </div>
            ) : (
              <div className="prop-scene-list">
                {catalog.instances.map((inst) => {
                  const anims = animsByInstance.get(inst.id) || [];
                  const playingId = inst.playing || null;
                  return (
                    <div key={inst.id} className="prop-scene-item">
                      <div className="prop-scene-item__head">
                        <div className="prop-item__icon prop-item__icon--sm">
                          <Box size={16} />
                        </div>
                        <div className="prop-scene-item__info">
                          <div className="prop-item__title">
                            <b>{inst.title}</b>
                            <code>{inst.id}</code>
                            {playingId && (
                              <span className="prop-tag prop-tag--play">
                                <Play size={10} fill="currentColor" /> 播放中
                              </span>
                            )}
                          </div>
                          <em>
                            位置 {fmtVec(inst.position)} · 旋转 {fmtVec(inst.rotation)} · 缩放 {fmtNum(inst.scale)}
                          </em>
                        </div>
                        <div className="prop-item__actions">
                          {playingId && (
                            <button
                              type="button"
                              className="btn-soft prop-btn"
                              onClick={() => handleStopAnimation(inst)}
                              disabled={!!busy}
                            >
                              {busy === `stop:${inst.id}` ? <Loader2 size={14} className="is-spinning" /> : <Square size={13} />}
                              停止
                            </button>
                          )}
                          <button
                            type="button"
                            className="icon-btn prop-icon-danger"
                            title="从画面移除"
                            aria-label={`从画面移除 ${inst.title}`}
                            onClick={() => handleRemoveInstance(inst)}
                            disabled={!!busy}
                          >
                            {busy === `rm:${inst.id}` ? <Loader2 size={14} className="is-spinning" /> : <X size={16} />}
                          </button>
                        </div>
                      </div>

                      <div className="prop-anims">
                        {anims.length === 0 ? (
                          <div className="prop-anims__empty">还没有动画序列。可以告诉 TA「让 xx 在原地左右来回摆动并循环」。</div>
                        ) : (
                          anims.map((anim) => {
                            const active = playingId === anim.id;
                            const keyCount = (anim.keyframes || []).length;
                            return (
                              <div key={anim.id} className={`prop-anim-row ${active ? 'is-playing' : ''}`}>
                                <div className="prop-anim-row__info">
                                  <b>{anim.name}</b>
                                  <span className="prop-tag">{fmtNum(anim.duration)}s</span>
                                  <span className="prop-tag">{anim.loop ? '循环' : '单次'}</span>
                                  <span className="prop-tag">{keyCount} 帧</span>
                                  {active && <span className="prop-tag prop-tag--play">播放中</span>}
                                </div>
                                <div className="prop-anim-row__actions">
                                  <button
                                    type="button"
                                    className="btn-soft prop-btn"
                                    onClick={() => handlePlayAnimation(inst, anim)}
                                    disabled={!!busy}
                                    title="播放这个动画序列"
                                  >
                                    {busy === `play:${anim.id}` ? <Loader2 size={13} className="is-spinning" /> : <Play size={13} />}
                                    {active ? '重播' : '播放'}
                                  </button>
                                  <button
                                    type="button"
                                    className="icon-btn prop-icon-danger"
                                    onClick={() => handleDeleteAnimation(anim)}
                                    disabled={!!busy}
                                    title="删除动画"
                                    aria-label={`删除动画 ${anim.name}`}
                                  >
                                    {busy === `delanim:${anim.id}` ? <Loader2 size={14} className="is-spinning" /> : <Trash2 size={14} />}
                                  </button>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <div className="modal__foot">
          <span className="picker-foot-note">
            道具坐标单位米：x 画面右 · y 向上 · z 朝镜头，原点在角色脚下地面中心。
          </span>
          <button type="button" className="btn-soft" onClick={onClose} disabled={!!busy}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
