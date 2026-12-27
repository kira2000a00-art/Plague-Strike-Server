import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

const MAGIC = Buffer.from("PSZR", "ascii");
const VERSION = 1;
const SIGNATURE_DOMAIN = Buffer.from("psz-credential-rotation-helper-receipt-signature-v1\0", "ascii");
const MAX_AGE_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 30;

export const CREDENTIAL_ROTATION_RECEIPT_ACTIONS = [
  "process_fenced", "secrets_staged", "credential_activated", "start_requested",
] as const;
export type CredentialRotationReceiptAction = typeof CREDENTIAL_ROTATION_RECEIPT_ACTIONS[number];

const ACTION_CODE: Record<CredentialRotationReceiptAction, number> = {
  process_fenced: 1, secrets_staged: 2, credential_activated: 3, start_requested: 4,
};

export interface ParsedCredentialRotationHelperReceipt {
  action: CredentialRotationReceiptAction;
  issuedAtUnixSeconds: bigint;
  sequence: bigint;
  expectedProcessGeneration: bigint;
  targetProcessGeneration: bigint;
  observedProcessGeneration: bigint;
  operationId: string;
  serverInstanceId: string;
  actionContextDigest: string;
  receiptId: string;
  helperSigningKeyId: string;
  signedBytes: Buffer;
  signature: Buffer;
  receiptBytes: Buffer;
  receiptDigest: string;
}

export interface VerifyCredentialRotationHelperReceiptInput {
  receipt: Uint8Array;
  helperReceiptPublicKey: Uint8Array;
  expectedHelperSigningKeyId: string;
  expectedAction: CredentialRotationReceiptAction;
  expectedOperationId: string;
  expectedServerInstanceId: string;
  expectedProcessGeneration: bigint;
  expectedTargetProcessGeneration: bigint;
  expectedObservedProcessGeneration: bigint;
  expectedActionContextDigest: string;
  minimumSequenceExclusive: bigint;
  nowUnixSeconds?: number;
}

function fail(): never {
  throw new TypeError("Invalid credential rotation helper receipt.");
}
function uuidBytes(value: string): Buffer {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return fail();
  return Buffer.from(value.replaceAll("-", ""), "hex");
}
function uuidText(value: Buffer): string {
  const h = value.toString("hex");
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
function idBytes(value: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) return fail();
  return Buffer.from(value, "ascii");
}
function writeU16(value: number): Buffer {
  const b=Buffer.alloc(2); b.writeUInt16BE(value); return b;
}
function writeU64(value: bigint): Buffer {
  if (value < 0n || value > 0xffffffffffffffffn) return fail();
  const b=Buffer.alloc(8); b.writeBigUInt64BE(value); return b;
}
function readId(b: Buffer, state: { offset: number }): string {
  if (state.offset + 2 > b.length) return fail();
  const n=b.readUInt16BE(state.offset); state.offset+=2;
  if (n < 1 || n > 128 || state.offset+n > b.length) return fail();
  const raw=b.subarray(state.offset,state.offset+n); state.offset+=n;
  const value=raw.toString("ascii");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value) || !Buffer.from(value,"ascii").equals(raw)) return fail();
  return value;
}
function readU64(b: Buffer, state: { offset: number }): bigint {
  if (state.offset+8>b.length) return fail();
  const n=b.readBigUInt64BE(state.offset); state.offset+=8; return n;
}
function readUuid(b: Buffer, state: { offset: number }): string {
  if (state.offset+16>b.length) return fail();
  const value=uuidText(b.subarray(state.offset,state.offset+16)); state.offset+=16;
  uuidBytes(value); return value;
}
function rawEd25519Public(raw: Uint8Array): KeyObject {
  if (!(raw instanceof Uint8Array) || raw.byteLength!==32) return fail();
  return createPublicKey({key:Buffer.concat([Buffer.from("302a300506032b6570032100","hex"),Buffer.from(raw)]),format:"der",type:"spki"});
}

/**
 * PSZR v1 wire layout (all integers unsigned big-endian):
 * magic[4], version[u16], action[u8], result[u8=0], flags[u16=0],
 * issued_at[u64], sequence[u64], expected_generation[u64],
 * target_generation[u64], observed_generation[u64],
 * operation_id[16], server_instance_id[16], action_context_digest[32],
 * receipt_id[u16 length + ASCII], helper_signing_key_id[u16 length + ASCII],
 * Ed25519 signature[64].
 * Signature input = domain || 0x00 || every preceding byte.
 */
export function parseCredentialRotationHelperReceipt(receipt: Uint8Array): ParsedCredentialRotationHelperReceipt {
  if (!(receipt instanceof Uint8Array) || receipt.byteLength < 4+2+1+1+2+40+32+32+2+1+2+1+64) return fail();
  const b=Buffer.from(receipt); let p=0;
  if (!b.subarray(0,4).equals(MAGIC)) return fail(); p+=4;
  const version=b.readUInt16BE(p); p+=2;
  const actionCode=b[p++], result=b[p++], flags=b.readUInt16BE(p); p+=2;
  const action=(Object.entries(ACTION_CODE).find(([,code])=>code===actionCode)?.[0]) as CredentialRotationReceiptAction|undefined;
  if(version!==VERSION || !action || result!==0 || flags!==0) return fail();
  const state={offset:p};
  const issuedAtUnixSeconds=readU64(b,state), sequence=readU64(b,state);
  const expectedProcessGeneration=readU64(b,state), targetProcessGeneration=readU64(b,state);
  const observedProcessGeneration=readU64(b,state);
  const operationId=readUuid(b,state), serverInstanceId=readUuid(b,state);
  if(state.offset+32>b.length) return fail();
  const actionContextDigest=b.subarray(state.offset,state.offset+32).toString("hex"); state.offset+=32;
  const receiptId=readId(b,state), helperSigningKeyId=readId(b,state);
  const signatureOffset=state.offset;
  if(signatureOffset+64!==b.length) return fail();
  const signature=b.subarray(signatureOffset);
  const signedBytes=b.subarray(0,signatureOffset);
  const receiptBytes=Buffer.from(b);
  return {action,issuedAtUnixSeconds,sequence,expectedProcessGeneration,targetProcessGeneration,
    observedProcessGeneration,operationId,serverInstanceId,actionContextDigest,receiptId,
    helperSigningKeyId,signedBytes,signature,receiptBytes,
    receiptDigest:createHash("sha256").update(receiptBytes).digest("hex")};
}

export function verifyCredentialRotationHelperReceipt(
  input: VerifyCredentialRotationHelperReceiptInput,
): ParsedCredentialRotationHelperReceipt {
  if (!/^[0-9a-f]{64}$/.test(input.expectedActionContextDigest) ||
      input.expectedProcessGeneration < 0n ||
      input.expectedTargetProcessGeneration !== input.expectedProcessGeneration+1n ||
      input.expectedObservedProcessGeneration !== input.expectedProcessGeneration ||
      input.minimumSequenceExclusive < 0n ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(input.expectedHelperSigningKeyId)) return fail();
  const parsed=parseCredentialRotationHelperReceipt(input.receipt);
  const now=input.nowUnixSeconds ?? Math.floor(Date.now()/1000);
  if(!Number.isSafeInteger(now)) return fail();
  const nowBig=BigInt(now);
  if(parsed.action!==input.expectedAction ||
     parsed.helperSigningKeyId!==input.expectedHelperSigningKeyId ||
     parsed.operationId!==input.expectedOperationId ||
     parsed.serverInstanceId!==input.expectedServerInstanceId ||
     parsed.expectedProcessGeneration!==input.expectedProcessGeneration ||
     parsed.targetProcessGeneration!==input.expectedTargetProcessGeneration ||
     parsed.observedProcessGeneration!==input.expectedObservedProcessGeneration ||
     parsed.actionContextDigest!==input.expectedActionContextDigest ||
     parsed.sequence<=input.minimumSequenceExclusive ||
     parsed.issuedAtUnixSeconds>nowBig+BigInt(CLOCK_SKEW_SECONDS) ||
     parsed.issuedAtUnixSeconds<nowBig-BigInt(MAX_AGE_SECONDS) ||
     !verify(null,Buffer.concat([SIGNATURE_DOMAIN,parsed.signedBytes]),
       rawEd25519Public(input.helperReceiptPublicKey),parsed.signature)) return fail();
  return parsed;
}
