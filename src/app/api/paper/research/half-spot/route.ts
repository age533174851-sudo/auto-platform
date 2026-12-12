import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseAdmin, getUserIdFromRequest } from '@/lib/supabase/admin';
import { readHalfSpotLedger } from '@/lib/engine/paperHalfSpotLedger';

export const dynamic='force-dynamic';
export const runtime='nodejs';
const headers={'Cache-Control':'no-store'};
export async function GET(req:NextRequest){
  const auth=req.headers.get('authorization');
  if(!auth)return NextResponse.json({ok:false,message:'로그인이 필요합니다.'},{status:401,headers});
  const sb=getSupabaseAdmin();
  if(!sb)return NextResponse.json({ok:false,code:'DATA_REQUIRED',message:'실행 장부 연결을 확인하지 못했습니다.'},{status:503,headers});
  const userId=await getUserIdFromRequest(auth);
  if(!userId)return NextResponse.json({ok:false,message:'로그인이 필요합니다.'},{status:401,headers});
  const result=await readHalfSpotLedger(sb,userId);
  return NextResponse.json(result,{status:result.ok?200:503,headers});
}
