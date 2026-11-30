import { useCallback, useEffect, useRef, useState } from 'react';
import { Shelf } from './pages/Shelf';
import { Mine } from './pages/Mine';
import { Reader } from './pages/Reader';
import { Settings } from './pages/Settings';
import { TabBar, type TabKey } from './components/TabBar';
import { useSettings } from './store/useSettings';
import { speechController } from './lib/tts/controller';
import { updateController } from './lib/update';
import { useUpdate } from './hooks/useUpdate';
import { UpdateSheet } from './components/UpdateSheet';
import { isNative, onCommandRejected, setDarkStatusIcons, setImmersive } from './lib/tts/native';
import { App as CapApp } from '@capacitor/app';

interface ToastData {
  msg: string;
  action?: { label: string; onClick: () => void };
}

export default function App() {
  const immersive = useSettings((s) => s.reader.immersive);
  const tts = useSettings((s) => s.tts);
  const updateSettings = useSettings((s) => s.update);
  const setUpdate = useSettings((s) => s.setUpdate);
  const updateState = useUpdate();
  const [tab, setTab] = useState<TabKey>('shelf');
  const [readerId, setReaderId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [toast, setToast] = useState<ToastData | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    speechController.applySettings(tts);
  }, [tts]);

  // 云端更新设置下发
  useEffect(() => {
    updateController.applySettings(updateSettings);
  }, [updateSettings]);

  // 启动时按配置自动检查更新（静默，不打扰；结果由用户主动打开弹层查看）
  useEffect(() => {
    updateController.applySettings(updateSettings);
    if (updateController.shouldAutoCheck()) {
      void updateController.check(false).then(() => {
        const now = updateController.markChecked();
        setUpdate({ lastCheckAt: now });
      });
    }
    // 只在首次挂载时检查，避免设置变化导致重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 启动时恢复上次的全屏状态
  useEffect(() => {
    void setImmersive(immersive);
  }, [immersive]);

  // 外壳跟随系统深浅色：浅色底用深色状态栏图标，深色底用浅色图标。
  // 阅读页有自己的主题逻辑（Reader.tsx），这里只在退出阅读页时接管。
  useEffect(() => {
    if (readerId) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => void setDarkStatusIcons(!mq.matches);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [readerId]);

  // 原生端：从后台回到前台时同步播放状态（通知栏可能改过播放/暂停）
  useEffect(() => {
    if (!isNative()) return;
    void speechController.warmup();
    const sub = CapApp.addListener('appStateChange', ({ isActive }) => {
      speechController.setAppForeground(isActive);
      if (isActive) void speechController.syncFromNative();
    });
    return () => {
      void sub.then((h) => h.remove());
    };
  }, []);

  const showToast = useCallback((msg: string, action?: ToastData['action']) => {
    setToast({ msg, action });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), action ? 6000 : 2400);
  }, []);

  // v1.8：在线失败降级的中文提示（文案统一来自 fallbackMessage）
  useEffect(() => speechController.onNotice((msg) => showToast(msg)), [showToast]);

  // v1.8：Android 12+ 后台启动前台服务被拒 -> 可感知提示 + 一次性重试入口
  useEffect(() => onCommandRejected((reason) => {
    showToast(reason, {
      label: '重试',
      onClick: () => {
        setToast(null);
        speechController.setAppForeground(true);
        void speechController.play();
      },
    });
  }), [showToast]);

  const switchTab = (next: TabKey) => {
    setTab(next);
    mainRef.current?.scrollTo({ top: 0 });
  };

  const openBook = (id: string) => setReaderId(id);

  // Android 返回键：先关覆盖层，再回书架页签，最后退出
  useEffect(() => {
    if (!isNative()) return;
    const sub = CapApp.addListener('backButton', () => {
      if (updateOpen) setUpdateOpen(false);
      else if (settingsOpen) setSettingsOpen(false);
      else if (readerId) setReaderId(null);
      else if (tab !== 'shelf') setTab('shelf');
      else void CapApp.exitApp();
    });
    return () => {
      void sub.then((h) => h.remove());
    };
  }, [readerId, settingsOpen, updateOpen, tab]);

  return (
    <div className="app">
      <div className="app__main" id="app-main" role="tabpanel" aria-labelledby={`tab-${tab}`} ref={mainRef} key={tab}>
        {tab === 'shelf' && <Shelf onOpen={openBook} onToast={showToast} />}
        {tab === 'mine' && (
          <Mine
            onOpenSettings={() => setSettingsOpen(true)}
            onOpenBook={openBook}
            onToast={showToast}
            onOpenUpdate={() => setUpdateOpen(true)}
          />
        )}
      </div>

      <TabBar active={tab} onChange={switchTab} />

      {readerId && (
        <Reader
          bookId={readerId}
          onBack={() => setReaderId(null)}
          onOpenSettings={() => setSettingsOpen(true)}
          onToast={showToast}
        />
      )}

      {settingsOpen && <Settings onBack={() => setSettingsOpen(false)} onToast={showToast} />}

      {updateOpen && (
        <UpdateSheet state={updateState} onClose={() => setUpdateOpen(false)} onToast={showToast} />
      )}

      {toast && (
        <div className="toast">
          <span>{toast.msg}</span>
          {toast.action && (
            <button
              onClick={toast.action.onClick}
              style={{
                marginLeft: 12,
                padding: '2px 10px',
                borderRadius: 6,
                border: '1px solid currentColor',
                background: 'transparent',
                color: 'inherit',
                fontSize: 12,
              }}
            >
              {toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
