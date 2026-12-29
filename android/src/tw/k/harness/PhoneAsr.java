package tw.k.harness;

import android.content.res.AssetManager;
import com.k2fsa.sherpa.onnx.OfflineRecognizer;
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig;
import com.k2fsa.sherpa.onnx.OfflineStream;
import java.util.function.BooleanSupplier;

/** CPU-only, packaged model. Never load two native models when a cancelled decode is finishing. */
final class PhoneAsr {
    static synchronized String decode(AssetManager assets,byte[] wav,BooleanSupplier cancelled) {
        if (cancelled.getAsBoolean()) return "";
        PhoneSpeech speech=new PhoneSpeech(wav);

        OfflineRecognizerConfig config=new OfflineRecognizerConfig();
        var model=config.getModelConfig();
        model.setNumThreads(3);
        model.setDebug(false);
        model.setTokens("asr/tokens.txt");
        model.setModelType("transducer");
        model.getTransducer().setEncoder("asr/encoder.onnx");
        model.getTransducer().setDecoder("asr/decoder.onnx");
        model.getTransducer().setJoiner("asr/joiner.onnx");
        OfflineRecognizer recognizer=new OfflineRecognizer(assets,config);
        try {
            int from=PhoneSpeech.HEADER;
            StringBuilder text=new StringBuilder();
            boolean hasWords=false;
            for (int i=0;i<speech.ends.size();i++) {
                int end=speech.ends.get(i);
                while (from<end) {
                    if (cancelled.getAsBoolean()) return "";
                    int to=speech.nextWindow(from,end);
                    if (speech.peakLevel(from,to)<=32) { from=to; continue; }
                    String part=recognize(recognizer,wav,from,to);
                    if (part.codePoints().noneMatch(Character::isLetterOrDigit)) {
                        // Keep usable speech on both sides of an unrecognized sound.
                        // The phone composer blocks submission until the gap is edited.
                        if (!speech.quietWindow(from,to) && !speech.mayBeClick(i))
                            text.append("〔未辨識〕");
                    } else {
                        if (text.length()>0 && latin(text.charAt(text.length()-1)) && latin(part.charAt(0)))
                            text.append(' ');
                        hasWords=true;
                        text.append(part);
                    }
                    from=to;
                }
            }
            return hasWords ? text.toString() : "";
        } finally { recognizer.release(); }
    }

    private static boolean latin(char c) {
        return (c>='a' && c<='z') || (c>='A' && c<='Z');
    }

    private static String recognize(OfflineRecognizer recognizer,byte[] wav,int from,int to) {
        float[] samples=new float[(to-from)/2];
        for (int n=0,k=from;n<samples.length;n++,k+=2)
            samples[n]=((wav[k]&255)|(wav[k+1]<<8))/32768f;
        OfflineStream stream=recognizer.createStream();
        try {
            stream.acceptWaveform(samples,16000);
            recognizer.decode(stream);
            return recognizer.getResult(stream).getText().trim();
        } finally { stream.release(); }
    }
}
