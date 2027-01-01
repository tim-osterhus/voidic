/** Value types and their layout. Lists, Bytes and records are flattened into one block of typed cells. */
import type { Scalar } from "./front.ts";

export type Value = number | boolean;
/** Its first cell is the current length. `cap` is missing for text that is not stored anywhere. */
export interface BytesType { kind: "bytes"; cap?: number }
/** A column is one field of every record in a list. A PURE routine may leave the length open. */
export interface ListType { kind: "list"; of: Type; length?: number; column?: true }
export interface RecordShape { kind: "record"; name: string; fields: { name: string; type: Type; offset: number }[]; cells: number; bytes: number }
export type Type = Scalar | BytesType | ListType | RecordShape;

export const text: BytesType = { kind: "bytes" };
export const isScalar = (type: Type): type is Scalar => typeof type === "string";
export const isText = (type: Type): type is BytesType => !isScalar(type) && type.kind === "bytes";
export const isList = (type: Type): type is ListType => !isScalar(type) && type.kind === "list";
export const isRecord = (type: Type): type is RecordShape => !isScalar(type) && type.kind === "record";

export function cells(type: Type): number {
  if (isScalar(type)) return 1;
  return isText(type) ? type.cap! + 1 : isList(type) ? type.length! * cells(type.of) : type.cells;
}
/** Storage on the machine: 4 bytes for Int and Fixed, 1 for Bool, 2 more than the capacity for Bytes. */
export function bytes(type: Type): number {
  if (isScalar(type)) return type === "Bool" ? 1 : 4;
  return isText(type) ? type.cap! + 2 : isList(type) ? type.length! * bytes(type.of) : type.bytes;
}
export function typeName(type: Type): string {
  if (isScalar(type)) return type;
  return isText(type) ? "Bytes" : isList(type) ? `${typeName(type.of)}[${type.length ?? ""}]` : type.name;
}
/** Any text fits Bytes here. Its capacity is checked when it is stored. */
export function fits(want: Type, got: Type): boolean {
  if (isList(want)) return isList(got) && fits(want.of, got.of) && (want.length === undefined || want.length === got.length);
  return want === got || isText(want) && isText(got);
}
/** Append the starting cells of a type: 0, false and empty text. */
export function blank(type: Type, out: Value[]) {
  if (isScalar(type)) out.push(type === "Bool" ? false : 0);
  else if (isText(type)) for (let i = 0; i <= type.cap!; i++) out.push(0);
  else if (isList(type)) for (let i = 0; i < type.length!; i++) blank(type.of, out);
  else for (const field of type.fields) blank(field.type, out);
}
