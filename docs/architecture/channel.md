# channelの保存と出力

[図](channel.svg) / [source](../../src/channel.ts)。全責務はchannel.tsが持つ。channel-state.tsやenqueueChannelはこの版には存在しない。

schema/ChannelError/channelDir、openChannel/readChannel/closeChannel/channelClosed、sendToChannelのinbox保存と到着順dedup、channelDeliveryState/withdrawFromChannel、claimPending/settle、emitClaimed、Claude waiter（親が非対話 = CLAUDE_CODE_ENTRYPOINT が sdk-* の時は待たず、今ある本文を1回だけ出して2、無ければ0）・Cursor hook/background receiver・Antigravity PostToolUse結合/PreInvocation・Stop hookでの取り出し/眠っている会話の起こし（`bindAntigravityChannel`/`takeAntigravityChannelTexts`）が同fileにある。Codexの送信は公式queueへ委譲する。

Antigravityの探索は索引で行う（`steer-channels/antigravity-unbound/<channel_id>`、`antigravity-conversations/<conv>/<channel_id>`、hook rootの`pending/<deliveryId>`と`conversations/<conv>/<deliveryId>`）。書く順序はchannel.json/bind.json（正）→会話の索引→未結合の索引の削除で、bindが途中で止まっても次の走査が続きを行う。閉じる時はclosed.jsonを先に書き、索引（claude-sessions、antigravity-unbound、antigravity-conversations、cursor-conversations）は失敗してもclose自体は失敗させずに外す。`.index-v1`は旧い置き場を1回だけ索引へ移した印。保持の掃除は10分に1回まで、hot pathを止めずに行い、開いたchannelには触れない。読み残しが無い閉じたchannelと確定したone-shotは24時間後、unknownやsendingのclaim・`outcome_unknown !== false`の失敗は7日後に消す。起こしは`waking/<conv>.json`のwx lockを1つだけ取った者が行い（admissionもspawnも1回）、起きた`agy`の最初のhook（markActive）かStop（clearActive）で外し、持ち主が死んでいればrenameで引き継ぐ。Claude waiterはchannel.jsonを1回だけ読む（不変）。背景受信は引き取る前に読み手を確かめ、居なければ何も出さずexit 5。

本人性はprocess.tsへ依頼する。読取失敗を死亡と判定しない。非Codexのclaimは排他hard link、sendingから出力後emitted、出力例外はunknownを保存してthrowする。settle失敗時に再出力しない。closed印は新送信拒否とwaiter終了を示し、未取得本文は残る。emittedはvendorの開始/業務完了の証明ではない。BridgeはSDK/CLI/既保存形式を利用し、自身のDB/予約/receiptを所有する。
