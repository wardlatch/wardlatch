// Read-only: the four agent refusals the proof page runs, as eth_call with state overrides, through the given RPC.
import { ethers } from "../../chain/node_modules/ethers/lib.esm/index.js";
import fs from "node:fs";
const RPC = process.argv[2];
const ABI = JSON.parse(fs.readFileSync("../../site/js/abi.js", "utf8").replace(/^[\s\S]*?window\.WARD_ABI\s*=\s*/, "").replace(/;\s*$/, ""));
const gi = new ethers.Interface(ABI.WardGate);
const GATE="0xd4E469490aCe19A9F9474067B160bf1C2C1b0feb", ADP="0x5a0Fd9986793775F3c1027f5e7015EAfF556bedD", V="0x79f19b8489B1bf1D79B18526473eaC2525ADC6B0", A="0xA44794c2d7cE73b89cCB3e782b271aa4DcE1842B";
const ETH="0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", USDG="0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const c=ethers.AbiCoder.defaultAbiCoder();
const swap=(tin,tout,fee,amt)=>c.encode(["uint8","bytes"],[0,c.encode(["tuple(address,address,uint24,uint256,uint256)"],[[tin,tout,fee,amt,0n]])]);
const LEASE="0xfbb7887fac00acb5c4f34665361342f0f5e856770e5796e683bbd28e13a84c36", FLOOR="0xfaaab69f71d33431998a6e680fc1eb62bba9787644a463a549adba6582b5d8a5";
const pad=n=>ethers.zeroPadValue(ethers.toBeHex(n),32);
const lease={[LEASE]:pad(4102444800n)}; // 2100-01-01
const cases=[
 ["over cap", swap(ETH,USDG,500,2000000000000000n), {[V]:{balance:"0xde0b6b3a7640000"},[GATE]:{stateDiff:{...lease}}}],
 ["below floor", swap(ETH,USDG,500,400000000000000n), {[V]:{balance:"0xde0b6b3a7640000"},[GATE]:{stateDiff:{...lease,[FLOOR]:pad(2000n*10n**27n)}}}],
 ["unapproved pool", swap(ETH,USDG,3000,10000000000000n), {[GATE]:{stateDiff:{...lease}}}],
 ["uncapped token", swap(USDG,ETH,500,50000n), {[GATE]:{stateDiff:{...lease}}}],
];
const body=cases.map((k,i)=>({jsonrpc:"2.0",id:i+1,method:"eth_call",params:[{from:A,to:GATE,data:gi.encodeFunctionData("execute",[V,[[ADP,k[1]]]])},"latest",k[2]]}));
const out=await (await fetch(RPC,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)})).json();
for (const [i,k] of cases.entries()) { const r=out.find(x=>x.id===i+1); let w=r.result?"ACCEPTED":JSON.stringify(r.error).slice(0,200); try{const e=gi.parseError(r.error.data.data||r.error.data); w=e.name+" "+e.args.map(String).join(" ");}catch{} console.log(k[0].padEnd(16),w); }
