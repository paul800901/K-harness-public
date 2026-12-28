package tw.k.harness;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

/** Owns one directly launched tool. The caller chooses the fixed tool and its arguments. */
final class PhoneToolProcess {
    static final int OUTPUT_LIMIT = 32768;
    static final String CUT = "\n（畫面輸出已截短）";
    static final String FORCE_PENDING = "已要求強制結束，但 Android 尚未確認程序退出，仍保留這項工作。";
    private Process process;
    private boolean cancelled, forceEligible, forced;
    private final Consumer<String> uncertain;

    PhoneToolProcess(Consumer<String> uncertain) { this.uncertain = uncertain; }
    PhoneToolProcess() { this(detail -> {}); }

    static final class Result {
        final String status, output, error;
        final Integer exitCode;

        Result(String status, String output, Integer exitCode, String error) {
            this.status = status;
            this.output = output;
            this.exitCode = exitCode;
            this.error = error;
        }
    }

    private static final class StreamCapture extends Thread {
        private final InputStream input;
        private final StringBuilder text = new StringBuilder();
        private boolean cut, failed;

        StreamCapture(InputStream input) {
            super("k-phone-tool-output");
            this.input = input;
            setDaemon(true);
        }

        @Override public void run() {
            try (InputStreamReader stream = new InputStreamReader(input, StandardCharsets.UTF_8)) {
                char[] buffer = new char[4096];
                int count;
                while ((count = stream.read(buffer)) != -1) {
                    synchronized (this) {
                        int keep = Math.min(count, OUTPUT_LIMIT - text.length());
                        text.append(buffer, 0, keep);
                        cut |= keep < count;
                    }
                }
            } catch (IOException e) {
                synchronized (this) { failed = true; }
            }
        }

        synchronized String content() { return text.toString() + (cut ? CUT : ""); }
        synchronized boolean incomplete() { return failed || isAlive(); }
    }

    synchronized boolean canStop() { return !cancelled && (process == null || process.isAlive()); }

    synchronized boolean canForceStop() { return forceEligible && !forced && process != null && process.isAlive(); }

    synchronized boolean forceStop() {
        if (!canForceStop()) return false;
        forced = true;
        requestForce(process,uncertain);
        return true;
    }

    // Some Android UNIXProcess versions implement destroyForcibly by calling destroy().
    // Keep using the owned Process and report a missing exit receipt instead of targeting a PID.
    static void requestForce(Process child,Consumer<String> pending) {
        child.destroyForcibly();
        Thread receipt = new Thread(() -> {
            try {
                if (!child.waitFor(2,TimeUnit.SECONDS))
                    pending.accept(FORCE_PENDING);
            } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        },"k-phone-force-receipt");
        receipt.setDaemon(true);
        receipt.start();
    }

    synchronized boolean stop() {
        if (canStop()) {
            cancelled = true;
            if (process != null) {
                Process child = process;
                child.destroy();
                Thread receipt = new Thread(() -> {
                    try {
                        if (!child.waitFor(3,TimeUnit.SECONDS)) {
                            synchronized (PhoneToolProcess.this) { forceEligible = true; }
                            uncertain.accept("已要求停止，手機工具程序仍在執行。");
                        }
                    } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                },"k-phone-tool-stop");
                receipt.setDaemon(true);
                receipt.start();
            }
            return true;
        }
        return false;
    }

    Result run(List<String> command, File directory, boolean rootCheck) throws IOException, InterruptedException {
        Process child;
        synchronized (this) {
            if (cancelled) return new Result("stopped", "", null, "");
            child = new ProcessBuilder(command).directory(directory).start();
            process = child;
        }
        StreamCapture stdout = new StreamCapture(child.getInputStream());
        StreamCapture stderr = new StreamCapture(child.getErrorStream());
        stdout.start();
        stderr.start();
        try {
            try { child.getOutputStream().close(); } catch (IOException ignored) { /* Neither fixed tool reads stdin. */ }
            int exit = child.waitFor();
            stdout.join(1000);
            stderr.join(1000);
            String output = stdout.content();
            String detail = stderr.content();
            if (stdout.isAlive() || stderr.isAlive()) return new Result("unknown",output,exit,"程序已退出，輸出尚未完整結束。");
            synchronized (this) {
                if (cancelled) {
                    // A root manager can own an approval dialog or helper beyond the su process.
                    if (rootCheck) return new Result("unknown", output, exit, "已中止本 App 的請求，root 管理程式的處理結果未確認。");
                    if (forced) return new Result("unknown",output,exit,"已要求強制結束，這次工作持有的手機工具程序已退出，工作結果未確認。");
                    return new Result("stopped", output, exit, detail);
                }
            }
            if (stdout.incomplete() || stderr.incomplete())
                return new Result("unknown", output, exit, "程序已結束，無法確認輸出是否完整。");
            if (exit != 0)
                return new Result("failed", output, exit, detail.isEmpty() ? "工具退出碼為 " + exit + "。" : detail);
            if (rootCheck && !"0".equals(output.trim()))
                return new Result("failed", output, exit, "手機未回報 root 身分。");
            return new Result("completed", output, exit, detail);
        } finally {
            // A Java worker interruption cannot turn a live child into a terminal receipt.
            boolean interrupted = false;
            while (child.isAlive()) {
                try { child.waitFor(); } catch (InterruptedException e) { interrupted = true; }
            }
            try { child.getInputStream().close(); } catch (IOException ignored) { }
            try { child.getErrorStream().close(); } catch (IOException ignored) { }
            if (interrupted) Thread.currentThread().interrupt();
        }
    }
}
