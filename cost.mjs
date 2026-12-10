const SCALES={OMR:3,AED:2};
const EMIRATES=new Set(['AD','DXB','SHJ','AJM','UAQ','RAK','FUJ']);
function check(ok){if(!ok)throw new RangeError('Invalid or incomplete trial cost inputs');}
function text(x,min=2,max=300){return typeof x==='string'&&x.trim().length>=min&&x.length<=max;}
function decimal(x,scale){check(typeof x==='string'&&/^\d{1,11}(?:\.\d{1,6})?$/.test(x));const [i,f='']=x.split('.');check(f.length<=scale);return BigInt(i+f.padEnd(scale,'0'));}
function format(x,d){const a=x<0n?-x:x;const s=a.toString().padStart(d+1,'0');return (x<0n?'-':'')+s.slice(0,-d)+'.'+s.slice(-d);}
export function calculateCost(d){
  check(d&&typeof d==='object'&&Object.hasOwn(SCALES,d.currency));const scale=SCALES[d.currency];
  check(d.originCountry==='OM'&&d.destinationCountry==='AE'&&d.mode==='ROAD'&&text(d.factory)&&text(d.loadingAddress)&&EMIRATES.has(d.emirate)&&text(d.deliveryAddress));
  check(d.borderCrossing===''||text(d.borderCrossing,2,120));
  check(typeof d.quantity==='string'&&/^\d{1,9}$/.test(d.quantity)&&BigInt(d.quantity)>0n);
  const unit=decimal(d.unit,6), freight=decimal(d.freight,scale);check(unit>0n);
  const divisor=10n**BigInt(6-scale);
  const purchase=(unit*BigInt(d.quantity)+divisor/2n)/divisor;
  const handlingMode=d.handlingMode;
  check(handlingMode==='included'||handlingMode==='separate'||handlingMode==='not-applicable');
  const handling=handlingMode==='separate'?decimal(d.handling,scale):(check(d.handling===''),0n);
  const logisticsMode=d.logisticsMode;
  check(logisticsMode==='applicable'||logisticsMode==='not-applicable');
  const logistics=logisticsMode==='applicable'?decimal(d.logistics,scale):(check(d.logistics===''),0n);
  const feeMode=d.feeMode;
  check(feeMode==='applicable'||feeMode==='not-applicable');
  const fees=feeMode==='applicable'?decimal(d.fees,scale):(check(d.fees===''),0n);
  const supply=purchase+freight+handling+logistics+fees;
  check(d.profitMode==='supply-only'||d.profitMode==='approved-inputs');
  const profit=d.profitMode==='approved-inputs'?decimal(d.netRevenue,scale)-supply:(check(d.netRevenue===''),null);
  return {supply:format(supply,scale),profit:profit===null?null:format(profit,scale)};
}
