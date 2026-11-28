import { useEffect, useState } from 'react';
import type { UpdateState } from '../types';
import { updateController } from '../lib/update';

/** 订阅云端更新状态 */
export function useUpdate(): UpdateState {
  const [state, setState] = useState<UpdateState>(updateController.getState());
  useEffect(() => updateController.subscribe(setState), []);
  return state;
}
