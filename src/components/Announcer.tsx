import { useEffect, useState } from 'react';
import { subscribeToAnnouncements } from '../lib/announcer';

/**
 * Visually hidden live regions. Messages are cleared and re-set so that repeated
 * identical announcements are still read out by screen readers.
 */
export function Announcer() {
  const [polite, setPolite] = useState('');
  const [assertive, setAssertive] = useState('');

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeToAnnouncements(({ message, politeness }) => {
      const set = politeness === 'assertive' ? setAssertive : setPolite;
      set('');
      clearTimeout(timer);
      timer = setTimeout(() => set(message), 50);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  return (
    <>
      <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {polite}
      </div>
      <div className="visually-hidden" role="alert" aria-live="assertive" aria-atomic="true">
        {assertive}
      </div>
    </>
  );
}
