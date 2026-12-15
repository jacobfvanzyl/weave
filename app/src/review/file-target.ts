import { createContext } from 'react';
import type { FileReference } from '@/markdown/file-reference';

export const OpenFile = createContext<((file: FileReference, trigger?: HTMLElement) => void) | undefined>(undefined);
