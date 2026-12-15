import { useEffect, useState } from 'react';
import { platform } from '@/app/platform';
import { Button, buttonVariants } from '@/components/ui/button';

export function useObjectURL(file?: File) {
  const [source, setSource] = useState<{ file: File; url: string }>();
  useEffect(() => {
    if (!file) return;
    const src = URL.createObjectURL(file);
    setSource({ file, url: src });
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return source && source.file === file ? source.url : undefined;
}

export function SaveCopy({ file, url }: { file: File; url?: string }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const save = platform().saveCopy;
  const canShare = !!navigator.share && navigator.canShare?.({ files: [file] });
  return (
    <div className="flex flex-wrap items-center justify-end gap-1">
      {error && <span role="alert">{error}</span>}
      {canShare && <Button variant="ghost" size="sm" onClick={() => {
        setError('');
        void navigator.share({ files: [file] }).catch((error) => { if (error.name !== 'AbortError') setError('Couldn’t share this file.'); });
      }}>Share</Button>}
      {save ? (
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={async () => {
          setSaving(true);
          setError('');
          try { await save(file); }
          catch { setError('Couldn’t save this copy.'); }
          finally { setSaving(false); }
        }}>Save copy</Button>
      ) : url && <a className={buttonVariants({ variant: 'ghost', size: 'sm' })} href={url} download={file.name}>Save copy</a>}
    </div>
  );
}
