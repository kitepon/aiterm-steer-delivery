# channelの保存と出力（正式0.5.1）

[図](channel.svg) / [source](../../src/channel.ts)。全責務はchannel.tsが持つ。channel-state.tsやenqueueChannelはこの版には存在しない。

schema/ChannelError/channelDir、openChannel/readChannel/closeChannel/channelClosed、sendToChannelのinbox保存と到着順dedup、channelDeliveryState/withdrawFromChannel、claimPending/settle、emitClaimed、Claude waiter（親が非対話 = CLAUDE_CODE_ENTRYPOINT が sdk-* の時は待たず、今ある本文を1回だけ出して2、無ければ0）・Cursor hook/background receiver・Antigravity PostToolUse結合/PreInvocation・Stop hookでの取り出し/眠っている会話の起こし（`bindAntigravityChannel`/`takeAntigravityChannelTexts`）が同fileにある。Codexの送信は公式queueへ委譲する。

本人性はprocess.tsへ依頼する。読取失敗を死亡と判定しない。非Codexのclaimは排他hard link、sendingから出力後emitted、出力例外はunknownを保存してthrowする。settle失敗時に再出力しない。closed印は新送信拒否とwaiter終了を示し、未取得本文は残る。emittedはvendorの開始/業務完了の証明ではない。BridgeはSDK/CLI/既保存形式を利用し、自身のDB/予約/receiptを所有する。
