import { useEffect, useState } from 'react';
import { speechController, type PlayerState } from '../lib/tts/controller';

/**
 * 订阅朗读控制器状态。
 * v1.8：PlayerState 新增 channel / onlineActive / fallback 三个字段，
 * 这里保持整体透传，消费者无需改动即可读到新状态。
 */
export function usePlayerState(): PlayerState {
  const [state, setState] = useState<PlayerState>(() => speechController.getState());
  useEffect(() => speechController.subscribe(setState), []);
  return state;
}
