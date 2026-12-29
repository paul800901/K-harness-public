package tw.k.harness;

import java.util.List;

/** Pure JVM regression for pauses and long recordings. No microphone or files. */
public final class PhoneSpeechTest {
    private static byte[] audio(int... durations) {
        int frames=0;
        for (int count:durations) frames+=Math.abs(count);
        byte[] wav=new byte[44+640*frames];
        int pos=44;
        for (int count:durations) {
            int level=count>0?1500:450;
            for (int n=0;n<Math.abs(count)*320;n++) {
                wav[pos++]=(byte)level;
                wav[pos++]=(byte)(level>>8);
                level=-level;
            }
        }
        return wav;
    }
    private static void check(boolean ok) { if (!ok) throw new AssertionError(); }
    public static void main(String[] args) {
        byte[] paused=audio(-100,200,-125,200,-600,75,-55);
        check(new PhoneSpeech(paused).ends.equals(List.of(44+417*640,44+1217*640,paused.length)));
        check(new PhoneSpeech(audio(80,-10,80)).ends.size()==1);
        check(new PhoneSpeech(audio(-500)).ends.size()==1);
        // Low background fluctuates between 15 and 70 every few frames.
        byte[] swell=audio(100,-120,100);
        for (int i=100;i<220;i++) for (int j=44+i*640;j<44+(i+1)*640;j+=2) {
            swell[j]=(byte)(i%12<6?15:70);
            swell[j+1]=0;
        }
        check(new PhoneSpeech(swell).ends.equals(List.of(44+212*640,swell.length)));
        byte[] fast=audio(15000);
        int start=44;
        for (int end:new PhoneSpeech(fast).ends) {
            check(end>start && (end-start)%640==0 && end-start<=1000*640);
            start=end;
        }
        check(start==fast.length);
        check(new PhoneSpeech(new byte[46]).ends.equals(List.of(46)));
        PhoneSpeech noise=new PhoneSpeech(audio(2,-50,100,-40,2,-50,20));
        check(noise.mayBeClick(0) && !noise.mayBeClick(1) && noise.mayBeClick(2) && !noise.mayBeClick(3));
        check(!new PhoneSpeech(audio(2)).mayBeClick(0));
        try { new PhoneSpeech(new byte[45]); throw new AssertionError(); }
        catch (IllegalArgumentException expected) {}
        System.out.println("PhoneSpeechTest passed");
    }
}
