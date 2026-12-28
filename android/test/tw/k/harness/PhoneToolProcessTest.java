package tw.k.harness;

import java.io.File;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

public final class PhoneToolProcessTest {
    private static final File cwd = new File(System.getProperty("user.dir"));

    private static List<String> child(String mode) {
        String java = new File(System.getProperty("java.home"),"bin/java").getAbsolutePath();
        return Arrays.asList(java,"-cp",System.getProperty("java.class.path"),PhoneToolProcessTest.class.getName(),"child",mode);
    }

    private static void check(boolean value,String label) { if (!value) throw new AssertionError(label); }

    public static void main(String[] args) throws Exception {
        if (args.length == 2 && "child".equals(args[0])) {
            switch(args[1]) {
                case "fail": System.out.print("body"); System.err.print("detail"); System.exit(7); break;
                case "notroot": System.out.print("1234"); break;
                case "zero": System.out.print("0"); break;
                case "flood":
                    for (int i = 0; i < 9000; i++) { System.out.print("abcd"); System.err.print("0123"); }
                    break;
                case "wait": Thread.sleep(30000); break;
                default: throw new AssertionError();
            }
            return;
        }
        PhoneToolProcess.Result failed = new PhoneToolProcess().run(child("fail"),cwd,false);
        check("failed".equals(failed.status) && failed.exitCode == 7 && "body".equals(failed.output) && "detail".equals(failed.error),"exit/stdout/stderr");
        PhoneToolProcess.Result noRoot = new PhoneToolProcess().run(child("notroot"),cwd,true);
        check("failed".equals(noRoot.status) && noRoot.exitCode == 0 && "1234".equals(noRoot.output),"uid evidence");
        check("completed".equals(new PhoneToolProcess().run(child("zero"),cwd,true).status),"uid zero fixture");
        PhoneToolProcess.Result longResult = new PhoneToolProcess().run(child("flood"),cwd,false);
        check("completed".equals(longResult.status) && longResult.output.endsWith(PhoneToolProcess.CUT)
                && longResult.error.endsWith(PhoneToolProcess.CUT),"bounded output with complete drain");
        PhoneToolProcess tool = new PhoneToolProcess();
        FutureTask<PhoneToolProcess.Result> task = new FutureTask<>(() -> tool.run(child("wait"),cwd,false));
        new Thread(task).start();
        Thread.sleep(350);
        tool.stop();
        PhoneToolProcess.Result interrupted = task.get(4,TimeUnit.SECONDS);
        check("stopped".equals(interrupted.status) && interrupted.exitCode != null,"confirmed stop");
        PhoneToolProcess cancelled = new PhoneToolProcess();
        cancelled.stop();
        check(cancelled.run(child("wait"),cwd,false).exitCode == null,"cancel before spawn");
        System.out.println("phone tool process: 6 checks passed");
    }
}
