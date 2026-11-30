/** Explicit independent PAPER slot. No exchange API and no default bot enrollment. */
export const PAPER_HALF_SPOT_V1 = Object.freeze({
  id:'wedom-half-one-r-spot-paper-v1', version:'research-1', market:'SPOT', mode:'PAPER',
  partialAtR:1, fraction:.5, feeRate:.0005, exitSlippageRate:.0002,
  maxEntries:1, riskFraction:.01,
  status:'ISOLATED_PAPER' as const,
});
export interface HalfSpotScope { userId:string; accountId:string; positionId:string; }
export interface HalfSpotQuote { price:string; at:string; }
export interface HalfSpotEntryReceipt {
  mode:'PAPER'; receiptId:string; symbol:string; quantity:string; price:string; at:string;
}
/** Entry and original +1R risk are recorded in the same database transaction. */
export async function openHalfSpotPaper(sb:any,scope:Omit<HalfSpotScope,'positionId'>,
  fill:HalfSpotEntryReceipt,initialStop:string) {
  if(fill?.mode!=='PAPER')return {paper:true,code:'PAPER_ENTRY_FILL_REQUIRED'};
  try{
    const {data,error}=await sb.rpc('paper_half_spot_open',{p_user:scope.userId,p_account:scope.accountId,
      p_receipt:fill.receiptId,p_symbol:fill.symbol,p_quantity:fill.quantity,p_price:fill.price,
      p_stop:initialStop,p_at:fill.at});
    if(error)throw Error(String(error.message??error));
    if(!data||data.paper!==true||!['OPENED','DUPLICATE'].includes(data.code)||!data.positionId)
      throw Error('PAPER_ENTRY_RESULT_REQUIRED');
    return data;
  }catch(e){return {paper:true,code:'ENTRY_NOT_RECORDED',reason:String(e)};}
}
export interface HalfSpotPaperBroker {
  mode:'PAPER';
  /** Implementations must replay the same receipt for a repeated requestId. */
  fill(request:HalfSpotScope & {requestId:string; quantity:string; price:string}):Promise<{
    mode:'PAPER'; requestId:string; receiptId:string; quantity:string; price:string; at:string;
  }|null>;
}
/** A target quote never becomes a fill: only an explicit PAPER broker receipt is settled.
 * An acknowledged half fill remains durable even if the later protection RPC fails. */
export async function runHalfSpotPaper(sb:any,scope:HalfSpotScope,quote:HalfSpotQuote,broker:HalfSpotPaperBroker|null) {
  // Adapter input can be absent at runtime. SQL retains numeric/freshness authority.
  if(!quote||typeof quote.price!=='string'||!quote.price.trim()||typeof quote.at!=='string'||!quote.at.trim())
    return {paper:true,code:'DATA_REQUIRED',reason:'시점이 있는 PAPER 가격을 확인하지 못했습니다'};
  const args={p_user:scope.userId,p_account:scope.accountId,p_position:scope.positionId,
    p_price:quote.price,p_at:quote.at};
  const call=async(action:string,extra:Record<string,unknown>={})=>{
    const {data,error}=await sb.rpc('paper_half_spot_step',{...args,p_action:action,...extra});
    if(error)throw Error(String(error.message??error));
    if(!data||data.paper!==true||!['WAIT_TARGET','WAIT_FILL','PARTIAL','HALF_FILLED',
      'PAPER_STOP_UPDATED','REPLAYED','CLOSED','EXIT_REQUIRED','PROTECTION_CHANGED'].includes(data.code))
      throw Error('PAPER_RESULT_REQUIRED');
    return data;
  };
  let state:any;
  try{state=await call('EVALUATE');}catch(e){return {paper:true,code:'DATA_REQUIRED',reason:String(e)};}
  if(state.code==='WAIT_FILL'){
    if(!/^\d+(?:\.\d+)?$/.test(state.filled)||!/^\d+(?:\.\d+)?$/.test(state.toFill)
      ||!Number.isFinite(Number(state.toFill))||!(Number(state.toFill)>0))
      return {paper:true,code:'DATA_REQUIRED',reason:'저장된 잔여 목표 수량을 확인하지 못했습니다'};
    if(!broker||broker.mode!=='PAPER')return {...state,code:'DATA_REQUIRED',reason:'PAPER 체결 어댑터가 필요합니다'};
    const requestId=`half:${scope.positionId}:${state.filled}`;
    let fill;
    try{fill=await broker.fill({...scope,requestId,quantity:state.toFill,price:quote.price});}
    catch(e){return {...state,code:'PAPER_FILL_UNKNOWN',reason:String(e)};}
    if(fill===null)return {...state,code:'UNFILLED',reason:'목표 도달, 체결 보고 없음'};
    if(!fill||typeof fill!=='object'||fill.mode!=='PAPER'||fill.requestId!==requestId||!fill.receiptId
      ||!/^\d+(?:\.\d+)?$/.test(fill.quantity)||!(Number(fill.quantity)>0))
      return {...state,code:'FILL_REQUIRED',reason:'이 의도의 실제 PAPER 체결 수량 보고가 필요합니다'};
    try{state=await call('FILL',{p_quantity:fill.quantity,p_receipt:fill.receiptId,p_price:fill.price,p_at:fill.at});}
    catch(e){return {...state,code:'SETTLEMENT_FAILED',reason:String(e)};}
    if(state.code==='REPLAYED'){
      try{state=await call('EVALUATE');}catch(e){return {paper:true,code:'DATA_REQUIRED',reason:String(e)};}
    }
  }
  if(state.code==='HALF_FILLED'){
    try{return await call('PROTECT');}
    catch(e){return {...state,code:'PROTECTION_FAILED',reason:String(e),halfFillRecorded:true};}
  }
  return state;
}
