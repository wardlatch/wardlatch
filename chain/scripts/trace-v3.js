const { ethers, network } = require("hardhat");
const abi = ethers.AbiCoder.defaultAbiCoder();
(async () => {
  const [s] = await ethers.getSigners();
  const UR = "0x8876789976dEcBfCbBbe364623C63652db8C0904", WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73", USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
  const path = ethers.solidityPacked(["address", "uint24", "address"], [WETH, 500, USDG]);
  const ur = new ethers.Contract(UR, ["function execute(bytes,bytes[],uint256) payable"], s);
  const blk = await ethers.provider.getBlock("latest");
  const cmds = "0x0b00";
  const inputs = [abi.encode(["address", "uint256"], ["0x0000000000000000000000000000000000000002", ethers.parseEther("0.01")]),
    abi.encode(["address", "uint256", "uint256", "bytes", "bool", "uint256[]"], ["0x0000000000000000000000000000000000000001", ethers.parseEther("0.01"), 0, path, false, []])];
  try {
    const tx = await ur.execute(cmds, inputs, blk.timestamp + 100, { value: ethers.parseEther("0.01"), gasLimit: 3_000_000 });
    await tx.wait(); console.log("ok");
  } catch (e) {
    const h = e.receipt?.hash || e.transactionHash || (await ethers.provider.getBlock("latest", true)).transactions.slice(-1)[0];
    console.log("revert", e.shortMessage || e.message);
    const tr = await network.provider.send("debug_traceTransaction", [h, { disableStorage: true, disableMemory: true, disableStack: false }]);
    // print CALL ops and their targets
    let depth = 0;
    for (const l of tr.structLogs) {
      if (["CALL", "STATICCALL", "DELEGATECALL"].includes(l.op)) {
        const st = l.stack; const to = "0x" + st[st.length - 2].slice(-40);
        console.log(" ".repeat(l.depth), l.op, to);
      }
      if (l.op === "REVERT" && l.depth !== depth) { console.log(" ".repeat(l.depth), "REVERT at depth", l.depth); depth = l.depth; }
    }
  }
})();
