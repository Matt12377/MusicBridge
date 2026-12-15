// 双声道 DSDIFF 原始 DSD64/128/256 与 DST64。链接既有的 ISO DST 参考解码器，不经过 PCM。
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <sys/stat.h>
#include <CommonCrypto/CommonDigest.h>
#include "dst_decoder.h"

#define CHECK(x) do { if (!(x)) {fprintf(stderr,"DSD 校验未通过，检查点 %d\n",__LINE__);exit(2);} } while(0)
#define BLOCK 4096
#define CHUNK 4704
static ebunch dec;
static uint8_t src[2*CHUNK+64], raw[2*CHUNK], planar[2][BLOCK], rev[256];
static uint64_t be(FILE *f, int n){
    uint64_t v=0;
    while(n--){int b=getc(f);CHECK(b!=EOF);v=(v<<8)|(unsigned)b;}
    return v;
}
static void le(FILE *f,uint64_t v,int n){while(n--){CHECK(putc(v&255,f)!=EOF);v>>=8;}}
static void seek(FILE *f,uint64_t n){CHECK(n<=INT64_MAX && !fseeko(f,n,SEEK_SET));}
static uint64_t pos(FILE *f){off_t n=ftello(f);CHECK(n>=0);return (uint64_t)n;}
static uint64_t chunk(FILE *f,char *id,uint64_t end){
    CHECK(pos(f)<=end && end-pos(f)>=12);
    CHECK(fread(id,1,4,f)==4);id[4]=0;
    uint64_t n=be(f,8);CHECK(n<=end-pos(f) && n+(n&1)<=end-pos(f));return n;
}
int main(int argc,char**argv){
    CHECK(argc==3);
    FILE *in=fopen(argv[1],"rb");CHECK(in);
    CHECK(!fseeko(in,0,SEEK_END));uint64_t size=pos(in);seek(in,0);
    CHECK(size>64 && be(in,4)==0x46524d38 && be(in,8)==size-12 && be(in,4)==0x44534420);
    uint64_t dst=0,dend=0;uint64_t rate=0;int channels=0,codec=0,compressed=0;char id[5];
    while(pos(in)<size){
        uint64_t n=chunk(in,id,size),stop=pos(in)+n;
        if(!strcmp(id,"PROP")){
            CHECK(n>=4 && be(in,4)==0x534e4420);
            while(pos(in)<stop){
                uint64_t m=chunk(in,id,stop),next=pos(in)+m;
                if(!strcmp(id,"FS  ")){CHECK(m==4 && !rate);rate=be(in,4);CHECK(rate==2822400||rate==5644800||rate==11289600);}
                if(!strcmp(id,"CHNL")){CHECK(m==10 && !channels && be(in,2)==2);uint64_t ch=be(in,8);
                    CHECK(ch==0x534c465453524754ULL||ch==0x4d4c46544d524754ULL);channels=1;}
                if(!strcmp(id,"CMPR")){CHECK(m>=4 && !codec);uint64_t v=be(in,4);CHECK(v==0x44535420||v==0x44534420);codec=v==0x44535420?1:2;}
                seek(in,next+(m&1));
            }
        }else if(!strcmp(id,"DST ")||!strcmp(id,"DSD ")){CHECK(!dst);compressed=!strcmp(id,"DST ");dst=pos(in);dend=stop;}
        seek(in,stop+(n&1));
    }
    CHECK(dst && rate && channels && codec);seek(in,dst);
    uint64_t frames,bytes;
    if(compressed){
        CHECK(codec==1 && rate==2822400 && chunk(in,id,dend)==6 && !strcmp(id,"FRTE"));
        frames=be(in,4);
        CHECK(frames && frames<10000000 && be(in,2)==75 && frames<=(dend-pos(in))/13);
        bytes=frames*CHUNK;CHECK(!DSTDecoderInit(&dec,2,64));
    }else{
        CHECK(codec==2 && dend>dst && !((dend-dst)%2));
        bytes=(dend-dst)/2;CHECK(bytes<UINT64_MAX/8);
        frames=(bytes+CHUNK-1)/CHUNK;
    }
    uint64_t groups=(bytes+BLOCK-1)/BLOCK,data=groups*BLOCK*2;
    FILE *out=fopen(argv[2],"w+bx");CHECK(out);
    fputs("DSD ",out);le(out,28,8);le(out,92+data,8);le(out,0,8);
    fputs("fmt ",out);le(out,52,8);le(out,1,4);le(out,0,4);le(out,2,4);le(out,2,4);
    le(out,rate,4);le(out,1,4);le(out,bytes*8,8);le(out,BLOCK,4);le(out,0,4);
    fputs("data",out);le(out,data+12,8);CHECK(pos(out)==92);
    for(int i=0;i<256;i++)for(int j=0;j<8;j++)rev[i]|=(((i>>j)&1)<<(7-j));
    CC_SHA256_CTX a,b;CC_SHA256_Init(&a);CC_SHA256_Init(&b);
    uint64_t frame=0;int used=0;
    while(pos(in)<dend){
        int count=CHUNK;
        if(compressed){
            uint64_t n=chunk(in,id,dend),stop=pos(in)+n;
        if(!strcmp(id,"DSTF")){
            CHECK(frame<frames && n && n<=CHUNK*2+1);
            CHECK(fread(src,1,n,in)==n);memset(src+n,0,sizeof(src)-n);
            uint32_t len=(uint32_t)n;
            CHECK(!DSTDecoderDecode(&dec,src,raw,(int)frame,&len));
            seek(in,stop+(n&1));
        }else{CHECK(!strcmp(id,"DSTC") && n==4);seek(in,stop);continue;}
        }else{
            if(dend-pos(in)<2*CHUNK)count=(int)((dend-pos(in))/2);
            CHECK(count>0 && fread(raw,2,count,in)==(size_t)count);
        }
        CC_SHA256_Update(&a,raw,2*count);frame++;
            for(int i=0;i<count;i++){
                planar[0][used]=rev[raw[i*2]];planar[1][used]=rev[raw[i*2+1]];
                if(++used==BLOCK){CHECK(fwrite(planar,1,sizeof(planar),out)==sizeof(planar));used=0;}
            }

    }
    CHECK(frame==frames && (!compressed || !DSTDecoderClose(&dec)));
    if(used){for(int c=0;c<2;c++)memset(planar[c]+used,0,BLOCK-used);CHECK(fwrite(planar,1,sizeof(planar),out)==sizeof(planar));}
    CHECK(pos(out)==92+data && !fflush(out));seek(out,92);
    for(uint64_t i=0;i<groups;i++){
        CHECK(fread(planar,1,sizeof(planar),out)==sizeof(planar));
        int take=bytes>BLOCK?BLOCK:(int)bytes;bytes-=take;
        for(int j=0;j<take;j++){raw[2*j]=rev[planar[0][j]];raw[2*j+1]=rev[planar[1][j]];}
        CC_SHA256_Update(&b,raw,take*2);
    }
    CHECK(!bytes && !fclose(in) && !fclose(out));
    uint8_t h[32],other[32];CC_SHA256_Final(h,&a);CC_SHA256_Final(other,&b);CHECK(!memcmp(h,other,32));
    for(int j=0;j<32;j++)printf("%02x",h[j]);printf(" %llu\n",(unsigned long long)frames);
    return 0;
}
