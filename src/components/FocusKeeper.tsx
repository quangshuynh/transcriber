import { Component, createRef, type ReactNode } from 'react';
import { firstButton, focusLost } from '../lib/focus';

interface FocusKeeperProps {
  children: ReactNode;
  className?: string;
  role?: string;
  'aria-label'?: string;
  /** Where focus goes when the container has no enabled button left. */
  fallback?: () => HTMLElement | null;
}

/**
 * A container that keeps keyboard focus inside it when the focused control disappears during an
 * update, whether the user caused it (Cancel) or the state changed on its own (a job finishing
 * while focus is on Pause). Without this, focus drops to the top of the page. Whether focus was
 * inside has to be checked just before React changes the DOM, which only a class component's
 * getSnapshotBeforeUpdate allows.
 */
export class FocusKeeper extends Component<FocusKeeperProps> {
  private readonly container = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(): boolean {
    const active = document.activeElement;
    return Boolean(active && active !== document.body && this.container.current?.contains(active));
  }

  override componentDidUpdate(_props: FocusKeeperProps, _state: unknown, hadFocus: boolean): void {
    if (!hadFocus || !focusLost()) return;
    (firstButton(this.container.current) ?? this.props.fallback?.() ?? null)?.focus();
  }

  override render() {
    const { children, className, role } = this.props;
    return (
      <div
        ref={this.container}
        className={className}
        role={role}
        aria-label={this.props['aria-label']}
      >
        {children}
      </div>
    );
  }
}
