import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import {
  parseCredentialRotationHelperReceipt,
  verifyCredentialRotationHelperReceipt,
  type CredentialRotationReceiptAction,
} from "./server-credential-rotation-helper-receipt.js";

const OP="3f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const SERVER="4f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const KEY_ID="helper-ed25519-2026-01";
const DIGEST="ab".repeat(32);
const DOMAIN=Buffer.from("psz-credential-rotation-helper-receipt-signature-v1\0","ascii");
const {publicKey,privateKey}=generateKeyPairSync("ed25519");
const publicRaw=publicKey.export({format:"der",type:"spki"}).subarray(-32);

function u16(n:number){const b=Buffer.alloc(2);b.writeUInt16BE(n);return b;}
function u64(n:bigint){const b=Buffer.alloc(8);b.writeBigUInt64BE(n);return b;}
function uuid(s:string){return Buffer.from(s.replaceAll("-",""),"hex");}
function id(s:string){const b=Buffer.from(s,"ascii");return Buffer.concat([u16(b.length),b]);}
function makeReceipt(overrides:Partial<{
  action:CredentialRotationReceiptAction;sequence:bigint;issued:bigint;operationId:string;
  serverId:string;expected:bigint;target:bigint;observed:bigint;digest:string;keyId:string;
}> = {}):Buffer{
 const x={action:"secrets_staged" as CredentialRotationReceiptAction,sequence:8n,issued:1_700_000_000n,
  operationId:OP,serverId:SERVER,expected:7n,target:8n,observed:7n,digest:DIGEST,keyId:KEY_ID,...overrides};
 const actionCode={process_fenced:1,secrets_staged:2,credential_activated:3,start_requested:4}[x.action];
 const unsigned=Buffer.concat([
  Buffer.from("PSZR","ascii"),u16(1),Buffer.from([actionCode,0]),u16(0),
  u64(x.issued),u64(x.sequence),u64(x.expected),u64(x.target),u64(x.observed),
  uuid(x.operationId),uuid(x.serverId),Buffer.from(x.digest,"hex"),id("receipt-0008"),id(x.keyId),
 ]);
 return Buffer.concat([unsigned,sign(null,Buffer.concat([DOMAIN,unsigned]),privateKey)]);
}
const verifyInput=(receipt:Buffer)=>({
 receipt,helperReceiptPublicKey:publicRaw,expectedHelperSigningKeyId:KEY_ID,
 expectedAction:"secrets_staged" as const,expectedOperationId:OP,expectedServerInstanceId:SERVER,
 expectedProcessGeneration:7n,expectedTargetProcessGeneration:8n,expectedObservedProcessGeneration:7n,
 expectedActionContextDigest:DIGEST,minimumSequenceExclusive:7n,nowUnixSeconds:1_700_000_000,
});

test("PSZR v1 verifies signed action, operation binding, digest and monotonic sequence",()=>{
 const receipt=makeReceipt();
 const parsed=verifyCredentialRotationHelperReceipt(verifyInput(receipt));
 assert.equal(parsed.action,"secrets_staged");
 assert.equal(parsed.sequence,8n);
 assert.equal(parsed.receiptId,"receipt-0008");
 assert.equal(parsed.receiptDigest,createHash("sha256").update(receipt).digest("hex"));
 assert.equal(parseCredentialRotationHelperReceipt(receipt).helperSigningKeyId,KEY_ID);
});

test("PSZR v1 rejects tampering, truncation, trailing bytes and wrong signature",()=>{
 const valid=makeReceipt();
 const tampered=Buffer.from(valid);tampered[20]^=1;
 assert.throws(()=>verifyCredentialRotationHelperReceipt(verifyInput(tampered)));
 assert.throws(()=>parseCredentialRotationHelperReceipt(valid.subarray(0,-1)));
 assert.throws(()=>parseCredentialRotationHelperReceipt(Buffer.concat([valid,Buffer.from([0])])));
 const wrongKey=generateKeyPairSync("ed25519");
 const bad=Buffer.concat([valid.subarray(0,-64),sign(null,Buffer.concat([DOMAIN,valid.subarray(0,-64)]),wrongKey.privateKey)]);
 assert.throws(()=>verifyCredentialRotationHelperReceipt(verifyInput(bad)));
});

test("PSZR v1 rejects replay, wrong operation/action/generation/digest and expired/future receipts",()=>{
 assert.throws(()=>verifyCredentialRotationHelperReceipt({...verifyInput(makeReceipt()),minimumSequenceExclusive:8n}));
 assert.throws(()=>verifyCredentialRotationHelperReceipt({...verifyInput(makeReceipt({operationId:"5f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10"}))}));
 assert.throws(()=>verifyCredentialRotationHelperReceipt({...verifyInput(makeReceipt({action:"process_fenced"}))}));
 assert.throws(()=>verifyCredentialRotationHelperReceipt({...verifyInput(makeReceipt({digest:"cd".repeat(32)}))}));
 assert.throws(()=>verifyCredentialRotationHelperReceipt({...verifyInput(makeReceipt({expected:6n,target:7n}))}));
 assert.throws(()=>verifyCredentialRotationHelperReceipt({...verifyInput(makeReceipt({issued:1_699_999_699n}))}));
 assert.throws(()=>verifyCredentialRotationHelperReceipt({...verifyInput(makeReceipt({issued:1_700_000_031n}))}));
});

test("PSZR v1 process-fenced receipt requires zero action digest and observed old generation",()=>{
 const fenced=makeReceipt({action:"process_fenced",digest:"00".repeat(32),sequence:1n});
 const input={...verifyInput(fenced),expectedAction:"process_fenced" as const,
  expectedActionContextDigest:"00".repeat(32),minimumSequenceExclusive:0n};
 assert.equal(verifyCredentialRotationHelperReceipt(input).sequence,1n);
 assert.throws(()=>verifyCredentialRotationHelperReceipt({...input,expectedObservedProcessGeneration:8n}));
});
