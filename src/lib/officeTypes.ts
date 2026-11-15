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

