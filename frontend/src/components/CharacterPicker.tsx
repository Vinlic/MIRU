import { useEffect, useState } from 'react';
import { Check, Pencil, RotateCcw, Save, Sparkles, Trash2, Upload, X } from 'lucide-react';
import type { AppConfig, CharacterInfo, CharacterMemory, VoiceInfo } from '../types';
import * as api from '../lib/api';
import type { CharacterPatch, ClothImportProfileSummary } from '../lib/api';
import { CharacterImporter } from './CharacterImporter';

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export type CharacterSaveResult = { ok: true; character: CharacterInfo } | { ok: false; error: string };
export type CharacterDeleteResult = { ok: true } | { ok: false; error: string };

interface CharacterPickerProps {
  open: boolean;
  onClose: () => void;
  characters: CharacterInfo[];
  voices: VoiceInfo[];
  currentId: string;
  onSelect: (id: string) => void;
  onSave: (id: string, patch: CharacterPatch) => Promise<CharacterSaveResult>;
  onReset: (id: string) => Promise<CharacterSaveResult>;
  onDelete: (id: string) => Promise<CharacterDeleteResult>;
  onImported: (
    character: CharacterInfo,
    partial: Partial<AppConfig>,
    profile: ClothImportProfileSummary,
    warning: string | null,
  ) => void;
}

interface CharacterForm {
  name: string;
  latin: string;
  tagline: string;
  bio: string;
  persona: string;
  default_voice: string;
  accent: string;
}

function formFrom(c: CharacterInfo): CharacterForm {
  return {
    name: c.name,
    latin: c.latin,
    tagline: c.tagline,
    bio: c.bio,
    persona: c.persona || '',
    default_voice: c.default_voice,
    accent: c.accent || '#f4a9bb',
  };
}

function thumbOf(c: CharacterInfo): string {
  return c.thumb || `/characters/${c.id}.jpg`;
}

export function CharacterPicker({
  open,
  onClose,
  characters,
  voices,
  currentId,
  onSelect,
  onSave,
  onReset,
  onDelete,
  onImported,
}: CharacterPickerProps) {
  const [broken, setBroken] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<CharacterForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<'list' | 'import'>('list');
  const [importBusy, setImportBusy] = useState(false);
  const [memory, setMemory] = useState<CharacterMemory | null>(null);
  const [memoryDraft, setMemoryDraft] = useState('');
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memoryStatus, setMemoryStatus] = useState<string | null>(null);
  const [editorTab, setEditorTab] = useState<'profile' | 'memory'>('profile');

  useEffect(() => {
    if (!open) {
      setEditingId(null);
      setForm(null);
      setError(null);
      setBusy(false);
      setView('list');
      setImportBusy(false);
      setEditorTab('profile');
    }
  }, [open]);

  useEffect(() => {
    if (!open || !editingId) {
      setMemory(null);
      setMemoryDraft('');
      setMemoryError(null);
      setMemoryStatus(null);
      setMemoryLoading(false);
      return;
    }
    let cancelled = false;
    setMemory(null);
    setMemoryDraft('');
    setMemoryError(null);
    setMemoryStatus(null);
    setMemoryLoading(true);
    api
      .getCharacterMemory(editingId)
      .then((m) => {
        if (cancelled) return;
        setMemory(m);
        setMemoryDraft(m.summary || '');
      })
      .catch((e) => {
        if (!cancelled) setMemoryError(errorText(e));
      })
      .finally(() => {
        if (!cancelled) setMemoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, editingId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (importBusy) return;
      if (editingId) {
        if (busy) return;
        setEditingId(null);
        setForm(null);
        setError(null);
      } else if (view === 'import') {
        setView('list');
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, editingId, busy, view, importBusy]);

  if (!open) return null;

  const editing = editingId ? characters.find((c) => c.id === editingId) || null : null;

  const openEditor = (c: CharacterInfo) => {
    setEditingId(c.id);
    setForm(formFrom(c));
    setError(null);
    setBusy(false);
    setEditorTab('profile');
  };

  const closeEditor = () => {
    if (busy) return;
    setEditingId(null);
    setForm(null);
    setError(null);
    setEditorTab('profile');
  };

  const setField = <K extends keyof CharacterForm>(key: K, value: CharacterForm[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    if (error) setError(null);
  };

  const handleSave = async () => {
    if (!editing || !form || busy) return;
    const name = form.name.trim();
    const persona = form.persona.trim();
    if (!name) {
      setError('名字不能为空');
      return;
    }
    if (persona.length < 10) {
      setError('角色设定至少需要 10 个字，写清楚她是谁、性格和说话方式');
      return;
    }
    setBusy(true);
    setError(null);
    const patch: CharacterPatch = {
      name,
      latin: form.latin.trim(),
      tagline: form.tagline.trim(),
      bio: form.bio.trim(),
      persona,
      default_voice: form.default_voice,
      accent: form.accent,
    };
    const res = await onSave(editing.id, patch);
    setBusy(false);
    if (res.ok) {
      setForm(formFrom(res.character));
      setEditingId(null);
      setForm(null);
      setEditorTab('profile');
    } else {
      setError(res.error);
    }
  };

  const handleReset = async () => {
    if (!editing || busy) return;
    const prompt = editing.custom
      ? `把「${editing.name}」恢复为导入时的角色设定？当前修改会被覆盖。`
      : `恢复「${editing.name}」的默认角色设定？当前修改会被覆盖。`;
    if (!window.confirm(prompt)) return;
    setBusy(true);
    setError(null);
    const res = await onReset(editing.id);
    setBusy(false);
    if (res.ok) {
      setForm(formFrom(res.character));
      setError(null);
    } else {
      setError(res.error);
    }
  };

  const handleDelete = async () => {
    if (!editing || busy) return;

    const ok = window.confirm(
      `从角色库删除「${editing.name}」？\n模型文件、缩略图和布料分析档案都会一并删除（你电脑上的原 .vrm 文件不受影响）。`,
    );
    if (!ok) return;
    setBusy(true);
    setError(null);
    const res = await onDelete(editing.id);
    setBusy(false);
    if (res.ok) {
      setEditingId(null);
      setForm(null);
      setError(null);
      setEditorTab('profile');
    } else {
      setError(res.error);
    }
  };

  const handleSaveMemory = async () => {
    if (!editing || memoryBusy) return;
    setMemoryBusy(true);
    setMemoryError(null);
    setMemoryStatus(null);
    try {
      const next = await api.updateCharacterMemory(editing.id, memoryDraft);
      setMemory(next);
      setMemoryDraft(next.summary || '');
      setMemoryStatus(next.summary ? '已保存，下一轮对话立即生效' : '已清空长期记忆摘要');
    } catch (e) {
      setMemoryError(errorText(e));
    } finally {
      setMemoryBusy(false);
    }
  };

  const handleClearMemory = async () => {
    if (!editing || memoryBusy) return;
    if (
      !window.confirm(
        `确定清空「${editing.name}」对你的全部记忆吗？\n最近对话原文和长期记忆摘要都会被删除，只影响这个角色。`,
      )
    ) {
      return;
    }
    setMemoryBusy(true);
    setMemoryError(null);
    setMemoryStatus(null);
    try {
      const next = await api.clearCharacterMemory(editing.id);
      setMemory(next);
      setMemoryDraft('');
      setMemoryStatus('已清空该角色对你的记忆');
    } catch (e) {
      setMemoryError(errorText(e));
    } finally {
      setMemoryBusy(false);
    }
  };

  const memoryPanel = editing ? (
    <div className="modal__body char-memory-panel">
      <div className="char-memory">
        <div className="char-memory__head">
          <b>TA 对你的记忆</b>
          <span>
            {memoryLoading
              ? '正在读取…'
              : memory
                ? `最近保留 ${memory.history_messages} 条对话（约 ${memory.context_tokens_estimate} tokens）${
                    memory.compacted_messages
                      ? ` · 已压缩 ${memory.compacted_messages} 条较早消息`
                      : ''
                  } · 摘要 ${memory.memory_chars} 字`
                : ''}
          </span>
        </div>
        <p className="char-memory__hint">
          每个角色独立保存对你的记忆，存放在本机 <code>data/memories/{editing.id}.json</code>，并随对话自动更新。可以在这里查看全部内容，或修改摘要 / 清空记忆。
        </p>
        {memoryLoading ? (
          <p className="char-memory__empty">正在读取「{editing.name}」对你的记忆…</p>
        ) : memory ? (
          <>
            <label className="form-field">
              <span>长期记忆摘要（可编辑）</span>
              <textarea
                className="memory-editor"
                rows={7}
                maxLength={4000}
                value={memoryDraft}
                placeholder="（暂无长期记忆摘要：对话变长后会自动生成）"
                onChange={(e) => {
                  setMemoryDraft(e.target.value);
                  setMemoryStatus(null);
                }}
              />
            </label>
            <div className="char-memory__actions">
              <span className="char-memory__status">
                {memoryStatus || (memoryDraft !== (memory.summary || '') ? '有未保存的修改' : '')}
              </span>
              <button
                type="button"
                className="btn-ghost btn-ghost--warn"
                onClick={() => void handleClearMemory()}
                disabled={memoryBusy || (memory.history_messages === 0 && !memory.summary)}
              >
                <Trash2 size={13} /> 清空全部记忆
              </button>
              <button
                type="button"
                className="btn-soft"
                onClick={() => void handleSaveMemory()}
                disabled={memoryBusy || memoryDraft === (memory.summary || '')}
              >
                {memoryBusy ? '保存中…' : '保存记忆摘要'}
              </button>
            </div>
            <div className="char-memory__history">
              <span>最近对话原文（{memory.history_messages} 条）</span>
              {memory.history.length ? (
                <div className="char-memory__messages">
                  {memory.history.map((m, i) => (
                    <div
                      key={i}
                      className={`char-memory__msg ${m.role === 'user' ? 'is-user' : 'is-assistant'}`}
                    >
                      <b>{m.role === 'user' ? '用户' : editing.name}</b>
                      <span>{m.content}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="char-memory__empty">还没有对话记忆。</p>
              )}
            </div>
          </>
        ) : null}
        {memoryError && <div className="char-editor__error" role="alert">{memoryError}</div>}
      </div>
    </div>
  ) : null;

  const headerTitle = editing
    ? editorTab === 'memory'
      ? `「${editing.name}」对你的记忆`
      : `编辑「${editing.name}」的角色设定`
    : view === 'import'
      ? '导入新的 VRM 角色'
      : '选择今天陪你的人';
  const eyebrow = editing
    ? editorTab === 'memory'
      ? 'CHARACTER MEMORY'
      : 'CHARACTER STUDIO'
    : view === 'import'
      ? 'MODEL IMPORT'
      : 'COMPANIONS';

  const handleCloseOrBack = () => {
    if (editing) {
      closeEditor();
    } else if (view === 'import') {
      if (!importBusy) setView('list');
    } else {
      onClose();
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) =>
        e.target === e.currentTarget && !busy && !importBusy && (editing ? closeEditor() : view === 'import' ? setView('list') : onClose())
      }
    >
      <div
        className={`modal picker-modal ${editing || view === 'import' ? 'picker-modal--editing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={headerTitle}
      >
        <div className="modal__head">
          <div>
            <span className="panel__eyebrow">{eyebrow}</span>
            <h2>{headerTitle}</h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={handleCloseOrBack}
            aria-label={editing ? '返回角色列表' : view === 'import' ? '返回角色列表' : '关闭角色选择'}
            disabled={busy || importBusy}
          >
            <X size={18} />
          </button>
        </div>

        {view === 'import' && !editing ? (
          <CharacterImporter
            voices={voices}
            onBack={() => setView('list')}
            onBusyChange={setImportBusy}
            onImported={onImported}
          />
        ) : editing && form ? (
          <>
            <div className="tabs char-editor-tabs">
              <button
                type="button"
                className={editorTab === 'profile' ? 'is-active' : ''}
                onClick={() => setEditorTab('profile')}
              >
                角色设定
              </button>
              <button
                type="button"
                className={editorTab === 'memory' ? 'is-active' : ''}
                onClick={() => setEditorTab('memory')}
              >
                TA 的记忆{memory ? ` · ${memory.history_messages} 条对话` : ''}
              </button>
            </div>
            {editorTab === 'memory' ? (
              memoryPanel
            ) : (
            <div className="modal__body char-editor">
              <div className="char-editor__side">
                <div className="char-editor__art" style={{ ['--accent' as string]: form.accent || editing.accent }}>
                  {!broken[editing.id] && (
                    <img
                      src={thumbOf(editing)}
                      alt={`${editing.name} 角色立绘`}
                      onError={() => setBroken((b) => ({ ...b, [editing.id]: true }))}
                    />
                  )}
                  <span className="char-editor__mono">{(form.latin || editing.latin || '?').slice(0, 1)}</span>
                  <div className="char-editor__shade" />
                </div>
                <div className="char-editor__caption">
                  <b>{form.name || editing.name}</b>
                  <span>{form.latin || editing.latin}</span>
                  {editing.customized ? (
                    <em className="is-custom">已自定义</em>
                  ) : editing.custom ? (
                    <em className="is-custom">导入角色</em>
                  ) : (
                    <em>默认设定</em>
                  )}
                </div>
                <p className="char-editor__note">
                  {editing.custom ? (
                    <>
                      这是一位导入的角色。修改会保存到本机 <code>data/custom-characters.json</code>，
                      并在她的下一句对话中生效；模型文件与布料分析档案保持不变。
                    </>
                  ) : (
                    <>
                      修改会保存到本机 <code>data/characters.json</code>，并在她的下一句对话中生效。
                      角色外观与动作规则由系统固定提供。
                    </>
                  )}
                </p>
                {editing.custom && editing.cloth_profile && (
                  <p className="char-editor__note">
                    布料分析档案：<code>{editing.cloth_profile}</code>
                  </p>
                )}
              </div>

              <div className="char-editor__form">
                <div className="form-row">
                  <label className="form-field">
                    <span>名字</span>
                    <input
                      value={form.name}
                      maxLength={12}
                      onChange={(e) => setField('name', e.target.value)}
                      placeholder="例如：诗乃"
                    />
                  </label>
                  <label className="form-field">
                    <span>英文名</span>
                    <input
                      value={form.latin}
                      maxLength={20}
                      onChange={(e) => setField('latin', e.target.value)}
                      placeholder="Shino"
                    />
                  </label>
                </div>

                <div className="form-row">
                  <label className="form-field form-field--wide">
                    <span>一句话标签</span>
                    <input
                      value={form.tagline}
                      maxLength={40}
                      onChange={(e) => setField('tagline', e.target.value)}
                      placeholder="温柔 · 细腻 · 小俏皮"
                    />
                  </label>
                  <label className="form-field">
                    <span>默认音色</span>
                    <select value={form.default_voice} onChange={(e) => setField('default_voice', e.target.value)}>
                      {(voices.length ? voices : [{ id: form.default_voice, name: form.default_voice, label: '', desc: '', lang: 'zh' }]).map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}{v.label ? ` · ${v.label}` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="form-field form-field--color">
                    <span>强调色</span>
                    <div className="color-input">
                      <input
                        type="color"
                        value={/^#[0-9a-fA-F]{6}$/.test(form.accent) ? form.accent : '#f4a9bb'}
                        onChange={(e) => setField('accent', e.target.value)}
                      />
                      <code>{form.accent}</code>
                    </div>
                  </label>
                </div>

                <label className="form-field">
                  <span>角色简介（显示在角色卡片上）</span>
                  <textarea
                    rows={2}
                    value={form.bio}
                    maxLength={240}
                    onChange={(e) => setField('bio', e.target.value)}
                    placeholder="一两句话介绍她给人的感觉"
                  />
                </label>

                <label className="form-field form-field--persona">
                  <span>角色设定（核心人设 Prompt）</span>
                  <textarea
                    rows={8}
                    value={form.persona}
                    maxLength={3000}
                    onChange={(e) => setField('persona', e.target.value)}
                    placeholder="用第二人称“你”描述她是谁、年龄、性格、说话方式、喜好、与用户的关系……"
                  />
                </label>
                <div className="form-hint">
                  <span>
                    用第二人称「你」来写：她是谁、性格与说话方式、对你的态度、喜欢或不喜欢什么。这段文字会放在每次对话系统提示词的最前面；
                    控制标签格式、动作规则等由系统自动追加，无需重复书写。
                  </span>
                  <em>{form.persona.length}/3000</em>
                </div>

                {error && <div className="char-editor__error" role="alert">{error}</div>}
              </div>
            </div>
            )}

            <div className="modal__foot">
              {editorTab === 'memory' ? (
                <>
                  <div className="char-editor__foot-left">
                    <span className="char-memory__foot-note">
                      每个角色的记忆独立保存在本机 <code>data/memories/{editing.id}.json</code>
                    </span>
                  </div>
                  <div className="char-editor__foot-right">
                    <button type="button" className="btn-soft" onClick={closeEditor} disabled={memoryBusy}>
                      关闭
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="char-editor__foot-left">
                    {editing.custom && (
                      <button
                        type="button"
                        className="btn-ghost btn-ghost--warn"
                        onClick={() => void handleDelete()}
                        disabled={busy}
                      >
                        <Trash2 size={14} /> 从角色库删除
                      </button>
                    )}
                    {editing.customized ? (
                      <button type="button" className="btn-ghost btn-ghost--warn" onClick={() => void handleReset()} disabled={busy}>
                        <RotateCcw size={14} /> {editing.custom ? '恢复导入时设定' : '恢复默认设定'}
                      </button>
                    ) : (
                      !editing.custom && <span>当前为默认设定</span>
                    )}
                  </div>
                  <div className="char-editor__foot-right">
                    <button type="button" className="btn-soft" onClick={closeEditor} disabled={busy}>
                      取消
                    </button>
                    <button type="button" className="btn-primary" onClick={() => void handleSave()} disabled={busy}>
                      {busy ? '正在保存…' : (<><Save size={14} /> 保存设定</>)}
                    </button>
                  </div>
                </>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="picker-grid">
              {characters.map((c) => {
                const selected = c.id === currentId;
                return (
                  <div
                    key={c.id}
                    className={`char-card ${selected ? 'is-selected' : ''}`}
                    style={{ ['--accent' as string]: c.accent }}
                  >
                    <button
                      type="button"
                      className="char-card__hit"
                      onClick={() => onSelect(c.id)}
                      aria-label={`选择角色 ${c.name}`}
                    >
                      <div className="char-card__art">
                        {!broken[c.id] && (
                          <img
                            src={thumbOf(c)}
                            alt={`${c.name} 角色预览`}
                            loading="lazy"
                            onError={() => setBroken((b) => ({ ...b, [c.id]: true }))}
                          />
                        )}
                        <span className="char-card__mono">{c.latin.slice(0, 1)}</span>
                        <div className="char-card__shade" />
                        {selected && (
                          <span className="char-card__check">
                            <Check size={13} /> 当前角色
                          </span>
                        )}
                      </div>
                      <div className="char-card__info">
                        <div className="char-card__name">
                          <b>{c.name}</b>
                          <span>{c.latin}</span>
                          {c.custom ? (
                            <i className="char-card__custom">已导入</i>
                          ) : (
                            c.customized && <i className="char-card__custom">自定义</i>
                          )}
                        </div>
                        <em>{c.tagline}</em>
                        <p>{c.bio}</p>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="char-card__edit"
                      onClick={(e) => {
                        e.stopPropagation();
                        openEditor(c);
                      }}
                      title={`编辑 ${c.name} 的角色设定`}
                      aria-label={`编辑 ${c.name} 的角色设定`}
                    >
                      <Pencil size={12} />
                      编辑设定
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="modal__foot">
              <span className="picker-foot-note">
                <Sparkles size={13} />
                角色卡可编辑名字、标签、简介、默认音色与人设 Prompt · 每个角色都有各自独立的持久记忆
              </span>
              <div className="char-editor__foot-right">
                <button
                  type="button"
                  className="btn-soft"
                  onClick={() => {
                    setEditingId(null);
                    setForm(null);
                    setError(null);
                    setView('import');
                  }}
                >
                  <Upload size={14} /> 导入 VRM 模型
                </button>
                <button type="button" className="btn-soft" onClick={onClose}>
                  取消
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
