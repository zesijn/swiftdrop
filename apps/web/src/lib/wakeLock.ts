import { useEffect, useState } from 'react';

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener?(type: string, listener: () => void): void;
}

/**
 * Keeps mobile/tablet screens awake while active file transfers or auto-reconnects are in progress,
 * preventing OS background throttling from killing WebRTC/WebSocket connections.
 */
export function useWakeLock(active: boolean): boolean {
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    const wakeLockApi = (
      navigator as Navigator & {
        wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> };
      }
    ).wakeLock;

    if (!active || !wakeLockApi) {
      setLocked(false);
      return;
    }

    let cancelled = false;
    let sentinel: WakeLockSentinelLike | null = null;

    const acquire = async () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      try {
        sentinel = await wakeLockApi.request('screen');
        if (cancelled) {
          await sentinel.release();
          sentinel = null;
          return;
        }
        setLocked(true);
        sentinel.addEventListener?.('release', () => {
          if (!cancelled) setLocked(false);
        });
      } catch {
        setLocked(false);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && (!sentinel || sentinel.released)) {
        void acquire();
      }
    };

    void acquire();
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (sentinel && !sentinel.released) {
        void sentinel.release().catch(() => {});
      }
      setLocked(false);
    };
  }, [active]);

  return locked;
}
