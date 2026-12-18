import { inTrial } from '@/app/pairing-profile';
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { AppController } from '@/app/app-controller';
import { requestOpenInbox } from '@/app/open-thread';
import { useAppResume } from '@/app/use-app-resume';
import type { PushEnvironment } from '@/host/protocol';
import { onIos } from './routes';

export type PushPreference = {
  status: 'available' | 'registered' | 'denied' | 'failed';
  enable(): void;
};

type NativeStatus = {
  status: PushPreference['status'] | 'unavailable' | null;
  environment: PushEnvironment | null;
  token: string | null;
  item: string | null;
};

/** Register only through the paired connection. A tap uses the same current
 * inbox lookup as a deep link, even if it arrived before the page was ready. */
export function usePush({ model, actions }: AppController): PushPreference | undefined {
  const [status, setStatus] = useState<PushPreference['status']>();
  const check = (ask: boolean) => {
    if (!inTrial && onIos()) void invoke('check_push', { ask }).catch(() => setStatus('failed'));
  };
  useAppResume(() => check(false));
  const update = actions.updatePush;
  useEffect(() => {
    if (inTrial || !onIos() || !update) return;
    let stopped = false;
    const read = async () => {
      if (stopped) return;
      const { status, token, environment, item } = await invoke<NativeStatus>('push_status');
      if (item && /^[a-zA-Z0-9_-]{1,128}$/.test(item)) requestOpenInbox(item);
      if (stopped || !environment || !status || status === 'unavailable') return;
      setStatus(status);
      const topic = 'com.veezee.weave';
      if (status === 'registered' && token) update({ topic, environment, token });
      if (status === 'denied' || status === 'available') update({ topic, environment });
    };
    const listenForChanges = listen('push-changed', () => {
      void read().catch(() => setStatus('failed'));
    });
    void listenForChanges.then(async () => {
      if (stopped) return;
      await read();
      if (!stopped) check(false);
    }).catch(() => setStatus('failed'));
    return () => {
      stopped = true;
      void listenForChanges.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [update]);
  if (model.canRegisterPush && status) return { status, enable: () => check(true) };
}
