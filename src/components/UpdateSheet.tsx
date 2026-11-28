import { useEffect } from 'react';
import type { UpdateState } from '../types';
import { APP_VERSION } from '../lib/version';
import { updateController } from '../lib/update';
import { IconClose, IconCloud, IconCheck, IconInfo } from './Icons';

interface UpdateSheetProps {
  state: UpdateState;
  onClose: () => void;
  onToast: (msg: string) => void;
}

/** 检查更新弹层：展示检查/下载/安装各阶段进度与结果，以及异常提示与重试 */
export function UpdateSheet({ state, onClose, onToast }: UpdateSheetProps) {
  // 打开即自动检查一次
  useEffect(() => {
    void updateController.check(true);
  }, []);

  const checking = state.stage === 'checking';
  const downloading = state.stage === 'downloading';
  const installing = state.stage === 'installing';
  const hasInfo = !!state.info;
  const canDownload = state.stage === 'available' && hasInfo;
  const canInstall = state.stage === 'downloaded';

  const doDownload = async () => {
    const ok = await updateController.download();
    if (ok) onToast('下载完成');
  };
  const doInstall = async () => {
    const ok = await updateController.install();
    if (ok) onToast('已打开安装界面');
  };

  return (
    <div className="upd-overlay" role="presentation" onClick={() => !downloading && !installing && onClose()}>
      <div className="upd-sheet" role="dialog" aria-modal="true" aria-label="检查更新" onClick={(e) => e.stopPropagation()}>
        <div className="upd-sheet__head">
          <div className="upd-sheet__title">
            <IconCloud size={18} />
            检查更新
          </div>
          <button className="icon-btn" aria-label="关闭" onClick={onClose}>
            <IconClose size={18} />
          </button>
        </div>

        <div className="upd-sheet__body">
          <div className="upd-current">
            <span>当前版本</span>
            <b>v{APP_VERSION}</b>
          </div>

          {/* 阶段指示：检查 → 下载 → 安装 */}
          <div className="upd-steps" aria-hidden="true">
            {['检查', '下载', '安装'].map((label, i) => {
              const stages: UpdateState['stage'][] = [['checking'], ['downloading', 'downloaded'], ['installing', 'installed']][i] as UpdateState['stage'][];
              const done =
                state.stage === 'installed' ||
                (i === 0 && ['available', 'downloading', 'downloaded', 'installing', 'installed', 'up-to-date'].includes(state.stage)) ||
                (i === 1 && ['downloaded', 'installing', 'installed'].includes(state.stage)) ||
                stages.includes(state.stage);
              const active = stages.includes(state.stage);
              return (
                <div className={`upd-step${done ? ' done' : ''}${active ? ' active' : ''}`} key={label}>
                  <span className="upd-step__dot">{done && !active ? <IconCheck size={12} /> : i + 1}</span>
                  <span>{label}</span>
                </div>
              );
            })}
          </div>

          {/* 进度条：检查/下载/安装阶段都显示 */}
          {(checking || downloading || installing) && (
            <div className="upd-progress">
              <div className="upd-progress__bar">
                <div className="upd-progress__fill" style={{ width: `${state.progress}%` }} />
              </div>
              <div className="upd-progress__text">{state.progress}%</div>
            </div>
          )}

          {/* 新版本信息 */}
          {hasInfo && ['available', 'downloading', 'downloaded', 'installing'].includes(state.stage) && (
            <div className="upd-info">
              <div className="upd-info__row">
                <span>最新版本</span>
                <b>v{state.info!.version}</b>
              </div>
              {state.info!.size > 0 && (
                <div className="upd-info__row">
                  <span>安装包大小</span>
                  <span>{(state.info!.size / 1048576).toFixed(1)} MB</span>
                </div>
              )}
              {state.info!.changelog && (
                <div className="upd-info__changelog">
                  <div className="upd-info__label">更新说明</div>
                  <pre>{state.info!.changelog}</pre>
                </div>
              )}
            </div>
          )}

          {/* 状态/错误提示 */}
          <div
            className={`upd-message upd-message--${state.stage}`}
            role="status"
            aria-live="polite"
          >
            <IconInfo size={15} />
            <span>{state.message || '准备检查…'}</span>
          </div>

          {/* 版本不匹配时给出手动处理指引 */}
          {state.stage === 'unsupported' && (
            <div className="upd-tip">
              主版本不同无法直接覆盖安装。请到 GitHub Releases 页面手动下载，并先卸载当前版本。
            </div>
          )}
        </div>

        <div className="upd-sheet__actions">
          {canDownload && (
            <>
              <button className="ghost-btn" onClick={() => updateController.ignoreCurrent()}>
                忽略此版本
              </button>
              <button className="upd-primary" onClick={() => void doDownload()}>
                下载更新
              </button>
            </>
          )}
          {downloading && (
            <button className="ghost-btn" onClick={() => void updateController.cancelDownload()}>
              取消下载
            </button>
          )}
          {canInstall && (
            <button className="upd-primary" onClick={() => void doInstall()}>
              安装更新
            </button>
          )}
          {(state.stage === 'error' || state.stage === 'up-to-date' || state.stage === 'unsupported') && (
            <button className="upd-primary" onClick={() => void updateController.check(true)}>
              {state.stage === 'error' ? '重试检查' : '重新检查'}
            </button>
          )}
          {state.stage === 'installed' && (
            <button className="upd-primary" onClick={onClose}>
              完成
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
