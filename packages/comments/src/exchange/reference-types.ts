export type ReferenceLanguage = 'fr' | 'en';
export type ReferenceText = string | string[];
export type ReferenceKind = 'concept' | 'citation' | 'image' | 'passage';

export interface ReferenceDocument {
  id: string; name: ReferenceText; title: ReferenceText; address?: string; file?: string;
}
export interface ReferencePlace {
  anchor: string; label?: ReferenceText; document?: number; in?: number;
}
export interface ReferenceSource { title?: ReferenceText; page?: ReferenceText; link?: string }
export interface ReferenceCharacteristic { name: ReferenceText; value: ReferenceText }
export interface ReferenceLink { word?: ReferenceText; to: number[] }
export interface ReferenceEntry {
  id: string; kind: ReferenceKind; title?: ReferenceText; line?: ReferenceText; text?: ReferenceText;
  type?: number; characteristics?: ReferenceCharacteristic[]; source?: ReferenceSource;
  links?: ReferenceLink[]; target?: number; passages?: number[];
}
export interface ReferencesBlock {
  format: 'document-references/1';
  version?: string; languages?: ReferenceLanguage[];
  documents: ReferenceDocument[]; places: ReferencePlace[]; references: ReferenceEntry[];
}

type Localized<T> = { [K in keyof T]: Exclude<T[K], undefined> extends ReferenceText ? string : T[K] };
export type ReadReferenceDocument = Localized<ReferenceDocument>;
export interface ReadReferencePlace extends Omit<Localized<ReferencePlace>, 'document' | 'in'> {
  document?: ReadReferenceDocument; in?: ReadReferencePlace;
}
export interface ReadReferenceEntry extends Omit<Localized<ReferenceEntry>,
  'type' | 'target' | 'passages' | 'source' | 'characteristics' | 'links'> {
  type?: ReadReferenceEntry; target?: ReadReferencePlace; passages?: ReadReferencePlace[];
  source?: Localized<ReferenceSource>; characteristics?: Localized<ReferenceCharacteristic>[];
  links?: { word?: string; to: ReadReferenceEntry[] }[];
}
/** A shared and potentially cyclic graph. Use structuredClone to copy it and writeReferences on the original block to serialize it. */
export interface ReadReferences {
  version?: string; language?: ReferenceLanguage;
  documents: ReadReferenceDocument[]; places: ReadReferencePlace[]; references: ReadReferenceEntry[];
}

export interface DocumentSetEntry extends ReferenceDocument { entries?: Record<string, string> }
export interface DocumentSet { format: 'document-set/1'; documents: DocumentSetEntry[] }
export interface DocumentSetOptions {
  documentId?: string;
  anchors?: ReadonlyMap<string, ReadonlySet<string>>;
}
