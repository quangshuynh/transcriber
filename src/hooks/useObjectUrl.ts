import { useEffect, useState } from 'react';

/**
 * Creates an object URL for a local file and revokes it when the file changes or the component
 * unmounts, so the browser can release the file reference.
 */
export function useObjectUrl(file: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file) return undefined;
    // The URL is an external resource whose lifetime must match this effect exactly (including
    // React's development re-mounts), so it is created and revoked here rather than memoized.
    const created = URL.createObjectURL(file);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUrl(created);
    return () => {
      URL.revokeObjectURL(created);
      setUrl((current) => (current === created ? null : current));
    };
  }, [file]);
  return file ? url : null;
}
