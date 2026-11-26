declare module '@/lib/wa-replay-guard' {
  const guard: {
    init(options?: { redisUrl?: string | null }): unknown;
    checkAndMark(msgId: string | undefined): Promise<boolean>;
  };
  export default guard;
}
