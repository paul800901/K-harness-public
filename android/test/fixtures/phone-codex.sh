# Offline stdin/stdout peer for Android app_process tests only. stdout is Codex-shaped JSONL.
mode=$(cat scenario)
if [ "$mode" = forcepipe ] || [ "$mode" = slowchallenge ]; then trap '' TERM; fi
while IFS= read -r line; do
  line=$(printf '%s' "$line" | sed 's#\\/#/#g')
  printf '%s\n' "$line" >> trace
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      if [ "$mode" = slowinit ]; then while [ ! -f continue-init ]; do sleep 0.05; done; fi
      printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"account/read"'*)
      case "$mode" in
        billing) account='{"type":"apiKey"}' ;;
        slowchallenge|latecancel|logintimeout|failchallenge|badlogin|badcode) account=null ;;
        login|cancel|cancelcomplete|cancelnotfound) if [ -f signed ]; then account='{"type":"chatgpt"}'; else account=null; fi ;;
        *) account='{"type":"chatgpt"}' ;;
      esac
      printf '{"id":%s,"result":{"account":%s}}\n' "$id" "$account" ;;
    *'"method":"account/login/start"'*)
      url=https://auth.openai.com/codex/device
      code=ABCD-TEST
      case "$mode" in
        login) url='https://auth.openai.com/codex/device?op=fixture%2Bvalue' ;;
        badlogin) url='https://invalid.invalid/codex/device?private=never-show' ;;
        badcode) code='@private-example' ;;
        slowchallenge|latecancel|logintimeout) touch waiting-challenge; continue ;;
        failchallenge)
          touch waiting-challenge
          while [ ! -e fail-challenge ]; do sleep 0.05; done
          exit 8 ;;
      esac
      printf '{"id":%s,"result":{"type":"chatgptDeviceCode","verificationUrl":"%s","userCode":"%s","loginId":"local-challenge"}}\n' "$id" "$url" "$code"
      if [ "$mode" = login ] || [ "$mode" = renew ]; then
        printf '%s\n' '{"method":"account/login/completed","params":{"loginId":"unrelated","success":false}}'
        touch signed
        printf '%s\n' '{"method":"account/login/completed","params":{"loginId":"local-challenge","success":true}}'
      fi ;;
    *'"method":"account/login/cancel"'*)
      if [ "$mode" = cancelcomplete ]; then
        touch signed
        printf '{"id":%s,"error":{"code":-32600,"message":"already completed"}}\n' "$id"
        printf '%s\n' '{"method":"account/login/completed","params":{"loginId":"local-challenge","success":true}}'
        continue
      fi
      if [ "$mode" = cancelnotfound ]; then printf '{"id":%s,"result":{"status":"notFound"}}\n' "$id"; continue; fi
      printf '%s\n' '{"method":"account/login/completed","params":{"loginId":"local-challenge","success":false}}'
      printf '{"id":%s,"result":{"status":"canceled"}}\n' "$id" ;;
    *'"method":"thread/start"'*|*'"method":"thread/resume"'*) printf '{"id":%s,"result":{"thread":{"id":"local-thread"}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      if [ "$mode" = delayed ]; then
        touch waiting-turn
        while [ ! -f release-turn ]; do sleep 0.05; done
      fi
      if [ "$mode" = refused ]; then
        printf '{"id":%s,"error":{"code":-32602,"message":"fixture rejection"}}\n' "$id"
        continue
      fi
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"previous-turn","status":"failed"}}}'
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"local-thread","turn":{"id":"local-turn"}}}'
      if [ "$mode" = events ]; then
        printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"local-thread","turnId":"local-turn","itemId":"p","delta":"early"}}'
      fi
      printf '{"id":%s,"result":{"turn":{"id":"local-turn"}}}\n' "$id"
      printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"other","turnId":"local-turn","itemId":"a","delta":"wrong"}}'
      printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"local-thread","turnId":"local-turn","itemId":"a","delta":"partial"}}'
      [ "$mode" = lost ] && exit 9
      if [ "$mode" = finalpersist ]; then
        printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"completed","items":[{"type":"agentMessage","id":"a","text":"stored before close"}]}}}'
      fi
      if [ "$mode" = detached ]; then exec >&-; sleep 2; touch survived; exit 0; fi
      if [ "$mode" = eof ]; then exec >&-; while read -r unused; do :; done; touch eof-received; exit 0; fi
      if [ "$mode" = events ]; then
        printf '%s\n' '{"method":"item/completed","params":{"threadId":"local-thread","turnId":"local-turn","item":{"id":"p","type":"agentMessage","text":null}}}'
        printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"completed","items":[{"id":"a","type":"agentMessage","text":"final snapshot"}]}}}'
      fi
      if [ "$mode" = expired ]; then
        printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"failed","error":{"codexErrorInfo":"unauthorized","message":"Unrelated text"}}}}'
      fi
      if [ "$mode" = quota ]; then
        printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"failed","error":{"codexErrorInfo":"usageLimitExceeded","message":"Try again at 2026-12-09T04:12:00Z. Private fixture example"}}}}'
      fi
      if [ "$mode" = finalitem ]; then
        printf '%s\n' '{"method":"item/completed","params":{"threadId":"local-thread","turnId":"local-turn","item":{"id":"a","type":"agentMessage","text":"final now"}}}'
        while [ ! -f saw-final ]; do sleep 0.05; done
        printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"completed"}}}'
        exit 0
      fi
      if [ "$mode" = drainexit ]; then
        while [ ! -f release-drain ]; do sleep 0.05; done
        printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"completed"}}}'
        exit 0
      fi
      if [ "$mode" = turn ]; then
        printf '%s\n' '{"id":701,"method":"item/commandExecution/requestApproval","params":{"threadId":"local-thread","turnId":"local-turn"}}'
      fi ;;
    *'"id":701'*)
      printf '%s\n' '{"method":"item/completed","params":{"threadId":"local-thread","turnId":"local-turn","item":{"id":"a","type":"agentMessage","text":"fixture result"}}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"completed"}}}' ;;
    *'"method":"turn/interrupt"'*)
      if [ "$mode" = stopreject ] || [ "$mode" = forcehold ] || [ "$mode" = forcepipe ]; then
        printf '{"id":%s,"error":{"code":-32000,"message":"fixture"}}\n' "$id"
        [ "$mode" = forcehold ] && continue
        if [ "$mode" = forcepipe ]; then
          while [ ! -e close-force-output ]; do sleep 0.05; done
          exec >&-
          touch force-output-closed
          i=0
          while [ ! -e release-forced ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done
          exit 0
        fi
        sleep 2
        printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"completed"}}}'
        continue
      fi
      printf '{"id":%s,"result":{}}\n' "$id"
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"local-thread","turn":{"id":"local-turn","status":"interrupted"}}}' ;;
  esac
done
if [ "$mode" = renew ]; then
  touch closing-login
  while [ ! -e release-login ]; do sleep 0.05; done
fi
case "$mode" in
  finalpersist|slowchallenge)
    touch "closing-$mode"
    i=0
    while [ ! -e "release-$mode" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done ;;
esac
