import { useRef, useState } from 'react';
import { ArrowLeft, Check, Loader2, RotateCcw, Sparkles, Upload } from 'lucide-react';
import type { AppConfig, CharacterInfo, VoiceInfo } from '../types';
import * as api from '../lib/api';
import type { ClothImportProfileSummary } from '../lib/api';
import { analyzeVrmForImport, type VrmImportAnalysis } from '../avatar/clothProfile';

interface CharacterImporterProps {
  voices: VoiceInfo[];
  onBack: () => void;
  onBusyChange: (busy: boolean) => void;
  onImported: (
    character: CharacterInfo,
    partial: Partial<AppConfig>,
    profile: ClothImportProfileSummary,
    warning: string | null,
  ) => void;
}

interface ImportForm {
  name: string;
  latin: string;
  tagline: string;
  bio: string;
  persona: string;
  default_voice: string;
  accent: string;
}

type Stage =
  | { kind: 'form' }
  | { kind: 'running'; step: number; progress: number; label: string }
  | {
      kind: 'done';
      character: CharacterInfo;
      profile: ClothImportProfileSummary;
      warning: string | null;
    }
  | { kind: 'error'; message: string; step: number; progress: number };

const STEPS = [
  { label: '上传并校验 VRM 文件', hint: '检查文件头与 VRM 扩展' },
  { label: '解析模型与服装候选', hint: '读取骨骼、网格并渲染预览' },
  { label: '识别布料区域', hint: '本地 Qwen4 视觉模型判定服装类型' },
  { label: '写入角色库', hint: '保存模型、缩略图与布料档案' },
];

const ROLE_LABELS: Record<string, string> = {
  skirt: '半身裙',
  dress: '连衣裙',
  apron: '围裙',
  cape: '披风 / 斗篷',
  sleeve: '袖子',
  ribbon: '飘带 / 蝴蝶结',
  top: '上衣',
  pants: '裤子',
  hair: '头发',
  body: '身体',
  accessory: '配饰',
  other: '其他',
};

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

function nameFromFile(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ').trim();
  return (base || '新角色').slice(0, 12);
}

export function CharacterImporter({ voices, onBack, onBusyChange, onImported }: CharacterImporterProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [form, setForm] = useState<ImportForm>(() => ({
    name: '',
    latin: '',
    tagline: '',
    bio: '',
    persona: '',
    default_voice: voices[0]?.id || 'Serena',
    accent: '#f4a9bb',
  }));
  const [formError, setFormError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: 'form' });

  const running = stage.kind === 'running';

  const setField = <K extends keyof ImportForm>(key: K, value: ImportForm[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (formError) setFormError(null);
  };

  const onPickFile = (picked: File | null) => {
    setFormError(null);
    if (!picked) return;
    if (!picked.name.toLowerCase().endsWith('.vrm')) {
      setFormError('只支持 .vrm 格式的模型文件（VRM 0.x / VRM 1.0）');
      setFile(null);
      return;
    }
    setFile(picked);
    setForm((prev) => (prev.name.trim() ? prev : { ...prev, name: nameFromFile(picked.name) }));
  };

  const runImport = async () => {
    if (!file || running) return;
    const name = form.name.trim();
    if (!name) {
      setFormError('请填写角色名字');
      return;
    }
    if (form.persona.trim() && form.persona.trim().length < 10) {
      setFormError('角色设定至少需要 10 个字，或者留空使用默认人设');
      return;
    }
    const maxMb = 300;
    if (file.size > maxMb * 1024 * 1024) {
      setFormError(`模型文件太大（上限约 ${maxMb} MB）`);
      return;
    }
    setFormError(null);
    onBusyChange(true);
    let lastStep = 0;
    let lastProgress = 0.01;
    const report = (step: number, progress: number, label: string) => {
      lastStep = step;
      lastProgress = Math.max(0, Math.min(1, progress));
      setStage({ kind: 'running', step, progress: lastProgress, label });
    };
    let analysis: VrmImportAnalysis | null = null;
    try {
      report(0, 0.01, '准备上传…');
      const upload = await api.uploadVrmFile(file, (ratio) => {
        report(0, 0.02 + ratio * 0.28, `上传模型文件 ${Math.round(ratio * 100)}%`);
      });

      report(1, 0.31, '解析 VRM 模型…');
      analysis = await analyzeVrmForImport(file, (ratio, label) => {
        report(1, 0.31 + ratio * 0.31, label);
      });

      let verdicts = analysis.heuristicVerdicts;
      let source: 'vlm' | 'heuristic' = 'heuristic';
      let warning: string | null = null;

      if (analysis.digest.length > 0) {
        report(2, 0.66, `本地模型识别布料区域（${analysis.digest.length} 个候选部件）…`);
        try {
          const res = await api.analyzeCloth(upload.upload_id, {
            model_name: file.name,
            candidates: analysis.digest,
            images: analysis.images,
          });
          const heuristicById = new Map(analysis.heuristicVerdicts.map((v) => [v.id, v]));
          const vlmById = new Map(res.verdicts.map((v) => [v.id, v]));
          verdicts = analysis.digest.map((cand) => {
            const v = vlmById.get(cand.id);
            if (v) return { ...v, source: 'vlm' as const };
            return (
              heuristicById.get(cand.id) ?? {
                id: cand.id,
                role: 'other' as const,
                cloth: false,
                pin: 'none' as const,
                fabric: 'other' as const,
                confidence: 0.2,
                source: 'heuristic' as const,
              }
            );
          });
          source = 'vlm';
        } catch (e) {
          warning = `本地视觉模型识别没有完成，已改用几何启发式结果（${errText(e)}）`;
        }
      } else {
        warning = '没有提取到服装候选部件，布料档案将为空（仍可正常使用该角色）';
      }

      report(3, 0.92, '写入角色库…');
      const profile = analysis.buildProfile(verdicts, source);
      const result = await api.commitCharacterImport(upload.upload_id, {
        name,
        latin: form.latin.trim(),
        tagline: form.tagline.trim(),
        bio: form.bio.trim(),
        persona: form.persona.trim(),
        default_voice: form.default_voice,
        accent: form.accent,
        profile,
        thumbnail: analysis.thumbnail,
      });
      analysis.dispose();
      analysis = null;
      onImported(result.character, result.config, result.profile, warning);
      setStage({ kind: 'done', character: result.character, profile: result.profile, warning });
    } catch (e) {
      analysis?.dispose();
      setStage({ kind: 'error', message: errText(e), step: lastStep, progress: lastProgress });
    } finally {
      onBusyChange(false);
    }
  };

  // --------------------------------------------------------------- done view
  if (stage.kind === 'done') {
    const { character, profile, warning } = stage;
    const clothParts = profile.parts.filter((p) => p.cloth);
    const sourceLabel =
      profile.source === 'vlm' ? '本地 Qwen4 视觉模型识别' : '几何启发式识别（未使用视觉模型）';
    return (
      <>
        <div className="modal__body import-body">
          <div className="import-done">
            <div className="import-done__art" style={{ ['--accent' as string]: character.accent }}>
              {character.thumb && <img src={character.thumb} alt={`${character.name} 角色预览`} />}
              <div className="import-done__shade" />
              <span className="import-done__check">
                <Check size={14} /> 已加入角色库
              </span>
            </div>
            <div className="import-done__info">
              <h3>{character.name}</h3>
              <p className="import-done__tagline">{character.tagline || character.latin || '新导入的角色'}</p>
              <div className="import-done__block">
                <span className="import-done__label">布料区域分析</span>
                <em>{sourceLabel}</em>
                {clothParts.length > 0 ? (
                  <ul className="import-result-list">
                    {clothParts.map((p) => (
                      <li key={p.id}>
                        <i style={{ background: 'var(--rose)' }} />
                        <b>{ROLE_LABELS[p.role] || p.role}</b>
                        <span>
                          固定点：{p.pin === 'none' ? '无' : p.pin} · 置信度 {Math.round(p.confidence * 100)}%
                        </span>
                        <code>#{p.id}</code>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="import-done__empty">
                    没有识别出需要布料模拟的柔软服装部件（共分析 {profile.part_count} 个候选区域）。
                  </p>
                )}
                <p className="import-done__note">
                  分析档案已保存为 <code>{profile.profile_url}</code>，模型文件本身未做任何修改。
                </p>
              </div>
              {warning && (
                <div className="import-done__warn" role="status">
                  {warning}
                </div>
              )}
            </div>
          </div>
        </div>
        <div className="modal__foot">
          <span className="picker-foot-note">
            <Sparkles size={13} />
            可以在角色卡上「编辑设定」随时修改名字、标签、音色与人设
          </span>
          <button type="button" className="btn-primary" onClick={onBack}>
            完成
          </button>
        </div>
      </>
    );
  }

  // ------------------------------------------------------------ running view
  if (stage.kind === 'running') {
    const pct = Math.round(stage.progress * 100);
    return (
      <div className="modal__body import-body">
        <div className="import-progress" role="status" aria-live="polite">
          <div className="import-progress__ring">
            <Loader2 size={26} />
          </div>
          <div className="import-progress__title">正在导入「{form.name.trim() || file?.name || '新角色'}」</div>
          <div className="import-progress__bar">
            <i style={{ width: `${Math.max(4, pct)}%` }} />
          </div>
          <div className="import-progress__label">
            <span>{stage.label}</span>
            <b>{pct}%</b>
          </div>
          <ol className="import-steps">
            {STEPS.map((s, i) => {
              const state = i < stage.step ? 'done' : i === stage.step ? 'active' : 'pending';
              return (
                <li key={s.label} className={`import-step is-${state}`}>
                  <span className="import-step__icon">
                    {state === 'done' ? (
                      <Check size={13} />
                    ) : state === 'active' ? (
                      <Loader2 size={13} className="is-spinning" />
                    ) : (
                      <i />
                    )}
                  </span>
                  <div>
                    <b>{s.label}</b>
                    <em>{s.hint}</em>
                  </div>
                </li>
              );
            })}
          </ol>
          <p className="import-progress__note">导入过程中请不要关闭窗口或切换角色。</p>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------- error view
  if (stage.kind === 'error') {
    const pct = Math.round(stage.progress * 100);
    return (
      <>
        <div className="modal__body import-body">
          <div className="import-progress import-progress--error">
            <div className="import-progress__title">导入没有完成</div>
            <div className="char-editor__error" role="alert">
              {stage.message}
            </div>
            <div className="import-progress__bar">
              <i style={{ width: `${Math.max(4, pct)}%` }} />
            </div>
            <div className="import-progress__label">
              <span>停在第 {stage.step + 1} 步：{STEPS[stage.step]?.label}</span>
              <b>{pct}%</b>
            </div>
            <p className="import-progress__note">
              模型尚未写入角色库，你可以修改信息后重新导入。
            </p>
          </div>
        </div>
        <div className="modal__foot">
          <button type="button" className="btn-soft" onClick={() => setStage({ kind: 'form' })}>
            <ArrowLeft size={14} /> 返回修改
          </button>
          <button type="button" className="btn-primary" onClick={() => void runImport()}>
            <RotateCcw size={14} /> 重新导入
          </button>
        </div>
      </>
    );
  }

  // --------------------------------------------------------------- form view
  return (
    <>
      <div className="modal__body import-body">
        <div className="form-row">
          <div className="form-field form-field--wide">
            <span>VRM 模型文件</span>
            <label className={`import-file ${file ? 'has-file' : ''}`}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".vrm"
                onChange={(e) => onPickFile(e.target.files?.[0] || null)}
              />
              <Upload size={18} />
              <div>
                <b>{file ? file.name : '点击选择 .vrm 文件'}</b>
                <em>
                  {file
                    ? `${(file.size / 1024 / 1024).toFixed(1)} MB · 点击可重新选择`
                    : '支持 VRM 0.x / 1.0，只在本地处理，不会上传到网络'}
                </em>
              </div>
            </label>
          </div>
          <label className="form-field">
            <span>默认音色</span>
            <select
              value={form.default_voice}
              onChange={(e) => setField('default_voice', e.target.value)}
            >
              {(voices.length
                ? voices
                : [{ id: form.default_voice, name: form.default_voice, label: '', desc: '', lang: 'zh' }]
              ).map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                  {v.label ? ` · ${v.label}` : ''}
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

        <div className="form-row">
          <label className="form-field">
            <span>名字</span>
            <input
              value={form.name}
              maxLength={12}
              onChange={(e) => setField('name', e.target.value)}
              placeholder="例如：小澪"
            />
          </label>
          <label className="form-field">
            <span>英文名</span>
            <input
              value={form.latin}
              maxLength={20}
              onChange={(e) => setField('latin', e.target.value)}
              placeholder="Mio"
            />
          </label>
          <label className="form-field form-field--wide">
            <span>一句话标签</span>
            <input
              value={form.tagline}
              maxLength={40}
              onChange={(e) => setField('tagline', e.target.value)}
              placeholder="温柔 · 安静 · 爱读书"
            />
          </label>
        </div>

        <label className="form-field">
          <span>角色简介（显示在角色卡片上，可选）</span>
          <textarea
            rows={2}
            value={form.bio}
            maxLength={240}
            onChange={(e) => setField('bio', e.target.value)}
            placeholder="一两句话介绍她给人的感觉"
          />
        </label>

        <label className="form-field form-field--persona-import">
          <span>角色设定（核心人设 Prompt，可留空）</span>
          <textarea
            rows={5}
            value={form.persona}
            maxLength={3000}
            onChange={(e) => setField('persona', e.target.value)}
            placeholder="留空将使用默认人设；也可以之后在角色卡「编辑设定」里补充。用第二人称“你”描述她是谁、性格与说话方式……"
          />
        </label>

        <div className="form-hint">
          <span>
            点击「开始导入」后会自动完成：上传并校验模型 → 渲染角色缩略图 → 提取服装候选区域 →
            由本地 Qwen4 视觉模型判断哪些部件是裙子 / 披风等布料 → 生成一份布料分析档案并保存到角色库。
            全程不会修改你的 .vrm 原文件。
          </span>
        </div>

        {formError && (
          <div className="char-editor__error" role="alert">
            {formError}
          </div>
        )}
      </div>

      <div className="modal__foot">
        <span className="picker-foot-note">
          <Sparkles size={13} />
          导入时会处理模型并生成布料区域分析档案
        </span>
        <div className="char-editor__foot-right">
          <button type="button" className="btn-soft" onClick={onBack}>
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => void runImport()}
            disabled={!file || running}
          >
            <Upload size={14} /> 开始导入
          </button>
        </div>
      </div>
    </>
  );
}
