// 只在相同分组交换，保留槽位和录音版本。候选太少时不强制换歌。
export function separateArtists<T>(source: readonly T[], artist:(item:T)=>string, tier:(item:T)=>string):T[] {
  const order=source.map((_,i)=>i);
  const keys=source.map(artist);
  const groups=source.map(tier);
  function conflicts(ids:number[]) {
    const pairs: [number,number][]=[];
    for (let j=1;j<ids.length;j++) for (let i=Math.max(0,j-3);i<j;i++) {
      if (keys[ids[j]!] && keys[ids[j]!]===keys[ids[i]!]) pairs.push([j,i]);
    }
    return pairs;
  }
  // 每次必须严格减少冲突次数。优先消除冲突，再尽量少移动。
  for (;;) {
    const current=conflicts(order);
    if (!current.length) break;
    let best=Infinity;
    let swap:[number,number]|undefined;
    for (const pair of current) for (const pos of pair) {
      for (let i=Math.max(0,pos-8);i<=Math.min(order.length-1,pos+8);i++) {
        if (i===pos || groups[i]!==groups[pos] || Math.abs(i-order[pos]!)>4 || Math.abs(pos-order[i]!)>4) continue;
        const next=order.slice();
        next[i]=order[pos]!;next[pos]=order[i]!;
        const count=conflicts(next).length;
        if (count>=current.length) continue;
        const moved=next.filter((id,index)=>id!==index).length;
        const score=((count*(order.length+1)+moved)*9+Math.abs(i-pos))*(order.length+1)-Math.min(i,pos);
        if (score<best) {best=score;swap=[i,pos];}
      }
    }
    if (!swap) break;
    const [a,b]=swap;
    [order[a],order[b]]=[order[b]!,order[a]!];
  }
  return order.map(index=>source[index]!);
}

// 探索先轮选不同召回方向；每条通道内部保留原有排序。
export function diverseDirections<T>(entries:readonly T[], channel:(t:T)=>string):T[] {
  const depths=new Map<string,number>();
  return entries.map(entry=>{
    const key=channel(entry), depth=depths.get(key)??0;
    depths.set(key,depth+1);
    return {entry,depth};
  }).sort((a,b)=>a.depth-b.depth).map(x=>x.entry);
}

export function knownLosslessFormat(format:string|undefined):boolean {
  return /^(?:FLAC|ALAC|DSF|DFF|DSD|APE|WV|TTA|TAK|PCM)(?:$|[\s/])/iu.test(format?.trim()??'');
}
