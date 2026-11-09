'use client';

import { useEffect, useRef, useState } from 'react';

/** The server owns the cross-device throttle; this check catches up when the app opens. */
export function useGoogleAutoRefresh(enabled: boolean, onChanged: () => Promise<void>) {
  const lastCheck = useRef(0);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let active = true, pending = false;
    async function check() {
      if (!active || pending || document.visibilityState !== 'visible' || Date.now() - lastCheck.current < 60000) return;
      pending = true; lastCheck.current = Date.now();
      try {
        const response = await fetch('/api/google/sync', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ automatic: true }), cache: 'no-store', signal: controller.signal,
        });
        if (!response.ok) throw new Error('Refresh unavailable');
        const result = await response.json();
        if (!active) return;
        setError('');
        if (result.ran) await onChanged();
      } catch {
        if (active && !controller.signal.aborted) setError('Automatic refresh could not finish. Your saved information is still here. Check your Google connections in Preferences.');
      } finally { pending = false; }
    }
    void check();
    const interval = setInterval(() => void check(), 5 * 60000);
    const resume = () => void check();
    window.addEventListener('focus', resume); document.addEventListener('visibilitychange', resume);
    return () => {
      active = false; controller.abort(); clearInterval(interval);
      window.removeEventListener('focus', resume); document.removeEventListener('visibilitychange', resume);
    };
  }, [enabled, onChanged]);
  return error;
}
