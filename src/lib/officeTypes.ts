export interface OfficeSheet {
  name: string;
  valuesPath: string;
  formulasPath?: string | null;
}

export interface OfficePreview {
  sourcePath: string;
  pdfPath: string;
  cached: boolean;
  engine: string;
  worksheets: OfficeSheet[];
}

export interface OfficeEngineStatus {
  available: boolean;
  path?: string | null;
  version?: string | null;
  message?: string;
}
