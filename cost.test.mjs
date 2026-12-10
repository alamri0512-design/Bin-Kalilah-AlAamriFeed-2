import {test} from 'node:test';
import {deepStrictEqual,throws} from 'node:assert/strict';
import {calculateCost} from './cost.mjs';
const base={currency:'OMR',originCountry:'OM',destinationCountry:'AE',mode:'ROAD',factory:'Test Oman factory',loadingAddress:'Mock site, Muscat',emirate:'AD',deliveryAddress:'Mock site, Abu Dhabi',borderCrossing:'',quantity:'1000',unit:'0.0985',freight:'30.200',handlingMode:'included',handling:'',logisticsMode:'not-applicable',logistics:'',feeMode:'applicable',fees:'1.300',profitMode:'supply-only',netRevenue:''};
test('OMR decimal arithmetic and no implied margin',()=>deepStrictEqual(calculateCost(base),{supply:'130.000',profit:null}));
test('approved net revenue and separately evidenced charges; vouchers are not costs',()=>deepStrictEqual(calculateCost({...base,handlingMode:'separate',handling:'2.125',logisticsMode:'applicable',logistics:'0.875',profitMode:'approved-inputs',netRevenue:'150.100',receiptVoucher:'40',paymentVoucher:'99'}),{supply:'133.000',profit:'17.100'}));
test('AED rounding and negative margin; no currency conversion',()=>deepStrictEqual(calculateCost({...base,currency:'AED',quantity:'1',unit:'2.005',freight:'10',fees:'0',profitMode:'approved-inputs',netRevenue:'10'}),{supply:'12.01',profit:'-2.01'}));
test('charges must be determined; conditions cannot double count',()=>{
 for(const change of [{freight:''},{quantity:'0'},{unit:'-1'},{handlingMode:''},{handling:'4.000'},{handlingMode:'separate'},{feeMode:''},{fees:''},{logistics:'3'},{profitMode:'approved-inputs'},{freight:'NaN'},{fees:'5.5555'},{netRevenue:'5'}])throws(()=>calculateCost({...base,...change}),RangeError);
});
test('only real-origin fields and UAE road destination accepted; no assumed border crossing',()=>{
 for(const change of [{mode:'AIR'},{destinationCountry:'OM'},{originCountry:'AE'},{emirate:'OTHER'},{factory:''},{loadingAddress:''},{deliveryAddress:''}])throws(()=>calculateCost({...base,...change}),RangeError);
});
