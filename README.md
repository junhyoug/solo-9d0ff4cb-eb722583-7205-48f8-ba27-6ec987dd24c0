# Kubernetes 索引作业 · 切片交付演练页

地图切片批量渲染还在进行时，值班员需要先把本批交付范围缩小，之后再扩回。
这个 Flask 页面把对应的 Indexed Job 调度规则做成可以手动操作的本地演练：
切片从 0 连续编号，随时改切片总数，模拟 Pod 交件和退出，核对成果清单与名额占用。

## 运行

```bash
docker compose up --build
# 打开 http://localhost:5000
```

改端口或初始切片数：

```bash
DRILL_TOTAL=8 docker compose up --build   # 初始 8 片（0-7）
```

不装 Docker 也可以直接跑：

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/gunicorn --bind 127.0.0.1:5000 --workers 1 --threads 4 app:app
```

注意：状态保存在进程内存里，必须单 worker 运行（`docker-compose.yml` 已经是
`--workers 1 --threads 4`）。用 `--reload` 或多 worker 会让页面看到不一致的状态。

## 页面上能做什么

| 操作 | 位置 | 效果 |
| --- | --- | --- |
| 改切片总数 | 顶部「切片总数」+「调整范围」 | 缩小：范围外任务变越界、成果撤下、Pod 开始退出；扩大：范围恢复，重新排队 |
| 交件 | Pod 卡片上的「交件」 | 成果进入成果清单；Pod 仍占名额 |
| 请求退出 | Pod 卡片上的「请求退出」 | Pod 进入「退出中」，**仍然占名额** |
| 完成退出 | 退出中 Pod 的「完成退出」 | 释放名额，立刻按空位补派 |
| 重置演练 | 「重置演练」 | 清空成果、Pod 和日志，按输入总数重开 |

顶部名额条实时显示 `占用 / 2`：蓝色是运行中的 Pod，橙色是退出中的 Pod。

### 连续点击与回包乱序怎么处理

- 一个 Pod 的请求在途时，**按钮不会被禁用**，其他 Pod 照常可以交件或退出，
  不同 Pod 的请求并发执行、互不等候。
- 同一个 Pod 连续点击（例如先「交件」再「请求退出」）会进入该 Pod 的 FIFO 队列，
  严格按点击顺序发往服务端、按顺序落地；排队/在途期间按钮显示虚线「处理中」样式，
  Pod 卡片上出现「处理中 N」徽标，点击不会被丢弃。
- 每次点击立刻出现一条「已排队」提示，每个操作的成功或拒收结果各自弹一条提示
  （toast 堆叠显示，不会互相覆盖），事件日志与各面板也会随快照刷新。
- 服务端给每个快照带一个单调递增的 `revision`（重置演练也不会归零）。前端只接受
  `revision` 更大的快照：回包乱序时，迟到的旧快照会被丢弃，成果清单、Pod 状态和
  名额占用一律以**已收到的最新服务端状态**为准。
- 「调整范围 / 重置演练」走独立的全局队列，只在全局操作在途时禁用顶部控件，
  不影响 Pod 卡片上的按钮。

## 规则（实现约定）

- 切片编号 `0..N-1`，连续，没有空洞。
- **名额上限 2**。运行中和退出中的 Pod 都算占用，`occupied = 运行 + 退出中`。
- 有空位就派发：每次派发都在范围内挑编号最小的、未完成且没有存活 Pod 的切片。
- **交件不释放名额**，Pod 退出才释放。
- 缩小范围时：
  - 范围内（`0..N-1`）的任务与成果完全不动；
  - 范围外已交付的成果从清单撤下，记入「撤下记录」；
  - 范围外还在运行的 Pod 转为「退出中」，名额继续被占用。
- 扩大范围时：
  - 被撤出的切片重新排队，`epoch + 1`（第 2 轮），之前的完成状态作废；
  - 首次纳入的切片 `epoch = 1`；
  - 如果同号旧 Pod 还没退出完，**不补派**，等它退出后才派新的；
  - 派发照旧受 2 个名额限制。
- **旧 Pod 迟到的成果一律不入清单**：交件时校验 `pod.epoch == tile.epoch` 且在范围内、
  Pod 不在退出中、切片没有已完成成果。任一不满足返回 409，清单不变。
- Pod 退出后不会再交件（返回 409）。
- 尺寸限制：总数 0-100，成果名截断到 80 字符。

## API

所有写操作返回 `{ok, kind, message, state}`；`state` 是整页快照，并带单调递增的
`revision` 字段（任何命令都会推进，包括拒收和无变化的调整；`reset` 也不会归零），
供客户端在回包乱序时判断快照新旧。拒绝类操作返回 HTTP 409，参数错误 400，Pod 不存在 404。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 当前快照 |
| POST | `/api/reset` | `{"total": 6}`，可省略 |
| POST | `/api/total` | `{"total": 3}` |
| POST | `/api/pods/<id>/deliver` | `{"name": "可选文件名"}` |
| POST | `/api/pods/<id>/exit` | 请求退出 |
| POST | `/api/pods/<id>/finish-exit` | 完成退出 |
| GET | `/healthz` | 容器健康检查 |

## 代码结构

```
app.py              Flask 路由 / 错误映射 / 单进程内存状态
simulator.py        纯状态机（线程安全、可单测，快照带单调 revision）
templates/index.html
static/app.js       前端渲染、每 Pod FIFO 操作队列、revision 防乱序覆盖、堆叠 toast
static/app.css
tests/              pytest：状态机 + HTTP
tests/js/           Node 原生脚本：前端队列/乱序/提示行为（无第三方依赖）
tools/drill_check.py 对运行中的服务做端到端演练核对（纯标准库）
Dockerfile, docker-compose.yml
```

## 验证

```bash
python3 -m pytest -q                          # 后端状态机 + HTTP（30 passed）
node tests/js/run_app_test.js                 # 前端行为（同 realm DOM/fetch 桩，16 项检查）
python3 -I tests/live_concurrency_probe.py    # 对运行中的服务做多线程并发压测

# 对运行中的服务跑完整演练：缩小 -> 扩回 -> 旧 Pod 迟到 ->
# revision 单调 -> 同 Pod 连续操作 -> 两 Pod 交错操作
python3 -I tools/drill_check.py http://127.0.0.1:5000
```

## 已知余项

- 状态只存在单进程内存里，重启即清空；没有持久化，也没有多副本方案。
  若要多副本，需要把状态机搬到共享存储（Redis 等）并加分布式锁。
- 页面没有安装真正的 Kubernetes 集群，也没有产生真实 Pod；这是按需求做的本地演练。
  「退出中 / 已退出」是操作员手动推进的两步，没有接真实的 grace period。
- 没有做自动轮询，其他浏览器标签页的改动要手动刷新才看得到；多标签同时操作时，
  本标签只会在自己的请求回包后刷新，乱序回包由 `revision` 保证不会回退页面状态。
- 名额上限 2、切片上限 100 是 `simulator.py` 里的常量，页面不可配置。
- 前端 FIFO 队列保证同一 Pod 的请求按点击顺序**发出**；服务端在单进程锁内按到达
  顺序处理，因此端到端顺序与点击顺序一致。若未来改成多副本部署，需要在服务端提供
  同 Pod 的串行化保障（见上一条多副本余项）。
- 本次环境没有 Docker 守护进程，`docker compose up --build` 无法实际执行；已用与
  Dockerfile 完全相同的 `gunicorn --workers 1 --threads 4` 命令、相同 `DRILL_TOTAL`
  和 `/healthz` 检查在本机启动真实服务，并通过全部端到端核对与并发压测。
  `Dockerfile` 与 `docker-compose.yml` 本次未改动，镜像构建路径仍然有效。
