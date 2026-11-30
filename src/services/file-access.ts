import { ACCEPT_ATTRIBUTE, AUDIO_EXTENSIONS, VIDEO_EXTENSIONS } from '../lib/files/kinds';

/** Minimal typing for the parts of the File System Access API used here (Chromium only). */
interface PermissionedHandle extends FileSystemFileHandle {
  queryPermission?: (options: { mode: 'read' }) => Promise<PermissionState>;
  requestPermission?: (options: { mode: 'read' }) => Promise<PermissionState>;
}

type OpenFilePicker = (options: {
  multiple?: boolean;
  types?: { description: string; accept: Record<string, string[]> }[];
  excludeAcceptAllOption?: boolean;
}) => Promise<FileSystemFileHandle[]>;

function openFilePicker(): OpenFilePicker | null {
  const candidate = (globalThis as { showOpenFilePicker?: unknown }).showOpenFilePicker;
  return typeof candidate === 'function' ? (candidate as OpenFilePicker).bind(globalThis) : null;
}

/** Whether this browser can keep a handle to a file for later sessions. */
export function supportsFileHandles(): boolean {
  return openFilePicker() !== null;
}

/** Settles the picker that is open, if any. */
let settleOpenPicker: ((file: File | null) => void) | null = null;

/** Opens the system file picker for one file. Resolves null if the user cancels. */
export function pickFile(): Promise<File | null> {
  // Only one picker can be open. Browsers without the "cancel" event never report that an
  // earlier one was dismissed, so it is settled now instead of waiting forever.
  settleOpenPicker?.(null);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ACCEPT_ATTRIBUTE;
    // Some browsers only report the selection for inputs that are in the document.
    input.hidden = true;
    document.body.append(input);
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (file: File | null) => {
      clearTimeout(cancelTimer);
      input.remove();
      if (settleOpenPicker === finish) settleOpenPicker = null;
      resolve(file);
    };
    settleOpenPicker = finish;
    input.addEventListener('change', () => finish(input.files?.[0] ?? null), { once: true });
    // Firefox can report the dialog closing just before the selection arrives (it does under
    // test automation), so a cancel only counts if no file follows within a moment.
    input.addEventListener(
      'cancel',
      () => {
        cancelTimer = setTimeout(() => finish(null), 1000);
      },
      { once: true },
    );
    input.click();
  });
}

/**
 * Picks files through the File System Access API so their handles can be stored and the files
 * reopened after a reload without selecting them again. Resolves null if the user cancels.
 */
export async function pickFilesWithHandles(): Promise<
  { file: File; handle: FileSystemFileHandle }[] | null
> {
  const picker = openFilePicker();
  if (!picker) return null;
  try {
    const extensions = [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS].map((ext) => `.${ext}`);
    const handles = await picker({
      multiple: true,
      types: [{ description: 'Video and audio', accept: { 'video/*': extensions, 'audio/*': [] } }],
    });
    return Promise.all(handles.map(async (handle) => ({ file: await handle.getFile(), handle })));
  } catch {
    return null;
  }
}

/**
 * Reopens a remembered file. Must be called from a user action (a click) because the browser
 * may ask the user to allow access again. Resolves null if access is denied or the file moved.
 */
export async function fileFromHandle(handle: FileSystemFileHandle): Promise<File | null> {
  const permissioned = handle as PermissionedHandle;
  try {
    let state = (await permissioned.queryPermission?.({ mode: 'read' })) ?? 'granted';
    if (state === 'prompt')
      state = (await permissioned.requestPermission?.({ mode: 'read' })) ?? 'denied';
    if (state !== 'granted') return null;
    return await handle.getFile();
  } catch {
    return null;
  }
}
