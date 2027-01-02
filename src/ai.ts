/** What went wrong in a call to Claude, by the code of the error. */
export const AI_MESSAGES: Record<string, string> = {
  cliNotInstalled: "Claude Code를 찾지 못했습니다. 설치하고 로그인한 뒤 다시 시도하십시오.",
  notLoggedIn:
    "Claude Code에 로그인되어 있지 않습니다. 터미널에서 claude를 실행해 로그인한 뒤 다시 시도하십시오.",
  notSubscription:
    "Claude 구독이 아니거나 API 키가 저장되어 있어 보내지 않았습니다. Claude Code에서 로그아웃한 뒤 구독 계정으로 다시 로그인하십시오.",
  customEnvironment:
    "Claude Code 설정 파일(.claude.json)에 env 항목이 있거나 파일을 읽지 못해 보내지 않았습니다. 파일을 확인한 뒤 다시 시도하십시오.",
  usageLimit: "Claude 구독의 사용 한도에 도달했습니다. 한도가 초기화된 뒤 다시 시도하십시오.",
  timeout: "Claude가 제때 답하지 않아 중단했습니다. 잠시 뒤 다시 시도하십시오.",
  cliFailed:
    "Claude Code에서 오류가 났습니다. 터미널에서 claude가 실행되는지 확인한 뒤 다시 시도하십시오.",
  noHelper:
    "Mac이 요청을 받지 않았습니다. Mac이 켜져 있고 deskloom이 열려 있는지, 그 Mac에서 iCloud 연동이 켜져 있는지 확인한 뒤 다시 시도하십시오.",
  helperNoConsent:
    "Mac에서 메모를 Claude에 보내는 데 동의하지 않아 보내지 않았습니다. Mac의 deskloom에서 ‘AI 정리’를 한 번 눌러 동의한 뒤 다시 시도하십시오.",
  unusableAnswer: "Claude의 답을 쓸 수 없어 반영하지 않았습니다. 다시 시도하십시오.",
};
