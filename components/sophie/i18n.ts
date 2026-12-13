import type { ErrorCode, Line, SubtitleLang } from "@/lib/sophie/protocol";

type Strings = {
  greeting: Line[];
  suggestions: string[];
  placeholder: string;
  placeholderBusy: string;
  placeholderListening: string;
  send: string;
  readPost: string;
  closeCard: string;
  loading: string;
  thinking: string;
  soundOn: string;
  soundOff: string;
  micStart: string;
  micStop: string;
  /** For the speech recognizer: what language the visitor is likely to speak. */
  recognitionLang: string;
  errors: Record<ErrorCode | "too_many" | "network", Line>;
};

/** A line Sophie says in Japanese, with a subtitle. */
const say = (ja: string, sub: string, emotion: Line["emotion"] = "sad"): Line => ({ ja, sub, emotion });

export const STRINGS: Record<SubtitleLang, Strings> = {
  ko: {
    greeting: [
      say("ようこそ！taeQさんのブログへ。", "환영해요! taeQ님의 블로그에 오신 걸 환영합니다.", "happy"),
      say("私は秘書のソフィーです。何でも気軽に聞いてくださいね。", "저는 비서 소피예요. 궁금한 건 편하게 물어봐 주세요.", "happy"),
    ],
    suggestions: ["이건 뭐하는 블로그야?", "너네 주인은 누구야? 소개해줘", "추천하는 글 있어?"],
    placeholder: "소피에게 물어보세요",
    placeholderBusy: "소피가 대답하는 중…",
    placeholderListening: "듣고 있어요…",
    send: "보내기",
    readPost: "글 읽으러 가기 →",
    closeCard: "글 카드 닫기",
    loading: "소피를 부르는 중…",
    thinking: "생각하는 중",
    soundOn: "소리 켜짐",
    soundOff: "소리 꺼짐",
    micStart: "말로 물어보기",
    micStop: "그만 듣기",
    recognitionLang: "ko-KR",
    errors: {
      spend_limit: say("ごめんなさい、今月はもうお休みなんです。", "이번 달 대화 예산을 다 써서 지금은 쉬는 중이에요. 글은 주소창에 /essay, /study, /project를 입력하면 바로 볼 수 있어요."),
      busy: say("今ちょっと混み合っています。", "지금 질문이 몰려서 잠깐 쉬어야 해요. 조금 뒤에 다시 물어봐 주세요."),
      too_many: say("ちょっと速すぎます！", "질문이 너무 빨라요! 잠깐 쉬었다가 다시 물어봐 주세요."),
      unavailable: say("今はお話しできないんです。", "소피가 지금 연결이 안 돼요. 블로그 주인에게 알려 주세요."),
      refusal: say("ごめんなさい、それにはお答えできません。", "죄송해요, 그 질문에는 답해 드리기 어려워요. 블로그에 관해 다른 걸 물어봐 주세요."),
      empty: say("あれ、考えがまとまりませんでした。", "음… 생각이 엉켰어요. 한 번만 다시 물어봐 주세요."),
      network: say("接続が切れてしまいました。", "연결이 끊겼어요. 다시 한 번 물어봐 주세요."),
      unknown: say("あっ、ちょっと問題が起きました。", "앗, 잠깐 문제가 생겼어요. 다시 한 번 물어봐 주세요."),
    },
  },
  en: {
    greeting: [
      say("ようこそ！taeQさんのブログへ。", "Welcome to taeQ's blog!", "happy"),
      say("私は秘書のソフィーです。何でも気軽に聞いてくださいね。", "I'm Sophie, the secretary here. Feel free to ask me anything.", "happy"),
    ],
    suggestions: ["What is this blog about?", "Who runs this blog?", "Any posts you'd recommend?"],
    placeholder: "Ask Sophie anything",
    placeholderBusy: "Sophie is answering…",
    placeholderListening: "Listening…",
    send: "Send",
    readPost: "Read the post →",
    closeCard: "Close post card",
    loading: "Calling Sophie…",
    thinking: "Thinking",
    soundOn: "Sound on",
    soundOff: "Sound off",
    micStart: "Ask by voice",
    micStop: "Stop listening",
    recognitionLang: "en-US",
    errors: {
      spend_limit: say("ごめんなさい、今月はもうお休みなんです。", "I'm taking a break for the rest of the month. You can still read the posts at /essay, /study and /project."),
      busy: say("今ちょっと混み合っています。", "It's a little crowded right now. Please ask again in a moment."),
      too_many: say("ちょっと速すぎます！", "That's a bit fast! Please wait a moment before asking again."),
      unavailable: say("今はお話しできないんです。", "I can't talk right now. Please let the blog's owner know."),
      refusal: say("ごめんなさい、それにはお答えできません。", "Sorry, I can't answer that one. Ask me something about the blog instead!"),
      empty: say("あれ、考えがまとまりませんでした。", "Hmm, my thoughts got tangled. Could you ask once more?"),
      network: say("接続が切れてしまいました。", "The connection dropped. Please ask again."),
      unknown: say("あっ、ちょっと問題が起きました。", "Oops, something went wrong. Please ask again."),
    },
  },
};
