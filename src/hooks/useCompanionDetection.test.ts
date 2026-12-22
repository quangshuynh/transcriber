// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { companion } from '../services/companion';
import { useCompanion } from '../state/companion';
import { useAppStore } from '../state/store';
import { useCompanionDetection } from './useCompanionDetection';

let detect: MockInstance<typeof companion.detect>;
let portChanged: MockInstance<typeof companion.portChanged>;

describe('useCompanionDetection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    detect = vi.spyOn(companion, 'detect').mockResolvedValue();
    portChanged = vi.spyOn(companion, 'portChanged').mockReturnValue();
    useCompanion.setState({ status: { phase: 'idle' }, seen: false });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('never looks for it while only files are being added', () => {
    renderHook(() => useCompanionDetection(false));
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(120_000);
    expect(detect).not.toHaveBeenCalled();
  });

  it('looks when links are imported and when the user comes back', () => {
    const { rerender, unmount } = renderHook(({ active }) => useCompanionDetection(active), {
      initialProps: { active: false },
    });
    rerender({ active: true });
    expect(detect).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('focus'));
    expect(detect).toHaveBeenCalledTimes(2);

    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(detect).toHaveBeenCalledTimes(2);
    hidden.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(detect).toHaveBeenCalledTimes(3);

    unmount();
    window.dispatchEvent(new Event('focus'));
    expect(detect).toHaveBeenCalledTimes(3);
  });

  it('keeps checking a connection, but does not search again and again without one', () => {
    renderHook(() => useCompanionDetection(true));
    vi.advanceTimersByTime(120_000);
    expect(detect).toHaveBeenCalledTimes(1);

    act(() => {
      useCompanion.setState({ status: { phase: 'connected', version: '2.1.0', ffmpeg: true } });
    });
    vi.advanceTimersByTime(60_000);
    expect(detect).toHaveBeenCalledTimes(3);
  });

  it('starts over on another port', () => {
    renderHook(() => useCompanionDetection(true));
    expect(portChanged).not.toHaveBeenCalled();
    act(() => useAppStore.getState().updateSettings({ companionPort: 28_800 }));
    expect(portChanged).toHaveBeenCalledTimes(1);
    expect(detect).toHaveBeenCalledTimes(2);
    expect(portChanged.mock.invocationCallOrder[0]).toBeLessThan(
      detect.mock.invocationCallOrder[1]!,
    );
  });
});
