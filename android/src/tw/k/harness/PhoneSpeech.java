package tw.k.harness;

import java.util.ArrayList;
import java.util.Arrays;

/** Byte offsets in a K recorder WAV (16 kHz, signed little-endian PCM, mono). */
final class PhoneSpeech {
    static final int HEADER=44, FRAME=640; // 20 ms
    final ArrayList<Integer> ends=new ArrayList<>();
    private final java.util.BitSet clicks=new java.util.BitSet();

    private void add(int end,int first,int last) {
        // A tap can produce a separate burst. Tolerate no-match only for a
        // positive, isolated burst spanning at most 100 ms, never a longer phrase.
        if (first>=0 && last-first<5) clicks.set(ends.size());
        ends.add(end);
    }

    boolean mayBeClick(int index) { return ends.size()>1 && clicks.get(index); }

    // Some on-device engines end a segmented session at the first pause, even with a
    // supplied audio source. Start a fresh request after each clear break. Keep every
    // sample exactly once, leaving 160 ms of the pause before the next utterance.
    PhoneSpeech(byte[] wav) {
        int size=wav.length-HEADER;
        if (size<=0 || (size&1)!=0) throw new IllegalArgumentException();
        int[] levels=new int[(size+FRAME-1)/FRAME];
        for (int i=0;i<levels.length;i++) {
            int start=HEADER+i*FRAME, end=Math.min(start+FRAME,wav.length);
            long sum=0;
            for (int j=start;j<end;j+=2) {
                int sample=(wav[j]&255) | (wav[j+1]<<8);
                sum+=sample*sample;
            }
            levels[i]=(int)Math.sqrt(sum*2/(end-start));
        }
        int[] sorted=levels.clone();
        Arrays.sort(sorted);
        int floor=sorted[sorted.length/10];
        // Combine the noise floor and speech level: a fixed ceiling near the
        // floor misses pauses over fluctuating noise. Keep room for softer words.
        int loud=sorted[sorted.length*9/10];
        int quiet=Math.max(32,Math.min(1200,Math.max(floor+floor/2,loud/16)));
        int last=-1, first=-1;
        for (int i=0;i<levels.length;i++) {
            if (levels[i]<=quiet) continue;
            if (last<0 || i-last-1>=18) {
                if (last>=0) add(HEADER+(i-8)*FRAME,first,last);
                first=i;
            } else if (i-first>=1000) {
                // Continuous speech can also exceed the recognizer's window. Once we
                // have 20 seconds, cut at a quiet 80 ms interval between 12 and 18 s.
                int cut=first+600, best=Integer.MAX_VALUE;
                for (int j=cut;j<=first+900;j++) {
                    int score=levels[j-2]+levels[j-1]+levels[j]+levels[j+1];
                    if (score<=best) { best=score; cut=j; }
                }
                ends.add(HEADER+cut*FRAME);
                first=cut;
            }
            last=i;
        }
        add(wav.length,first,last);
    }
}
