import { Agent, callable, routeAgentRequest } from "agents";
import { generateText, Output } from "ai";
import { createWorkersAI } from "workers-ai-provider";

type Player = "X" | "O";

type played = Player | null;

export type TicTacToeState = {
  board: [
    [played, played, played],
    [played, played, played],
    [played, played, played]
  ];
  currentPlayer: Player;
  winner: Player | null;
};

export class TicTacToe extends Agent<Env, TicTacToeState> {
  initialState: TicTacToeState = {
    board: [
      [null, null, null],
      [null, null, null],
      [null, null, null]
    ],
    currentPlayer: "X",
    winner: null
  };

  // The human is always X and the agent is always O.
  @callable()
  async makeMove(row: number, col: number) {
    if (this.state.winner || this.openCells().length === 0) {
      throw new Error("The game is over");
    }
    if (this.state.currentPlayer !== "X") {
      throw new Error("It's not your turn");
    }
    if (!this.openCells().includes(`${row},${col}`)) {
      throw new Error("Not an open cell");
    }
    this.play(row, col);

    if (this.state.winner || this.openCells().length === 0) return;

    const board = JSON.stringify(this.state.board);
    const cell = await this.chooseCell();
    // The human may have started a new game while the model was thinking.
    if (JSON.stringify(this.state.board) !== board) return;
    const [aiRow, aiCol] = cell.split(",").map(Number);
    this.play(aiRow, aiCol);
  }

  // Asks the model for O's move. Always returns an open cell: Output.choice
  // rejects any other answer, and then we pick a random one.
  private async chooseCell(): Promise<string> {
    const options = this.openCells();
    const workersai = createWorkersAI({ binding: this.env.AI });
    try {
      const { output } = await generateText({
        model: workersai("@cf/deepseek-ai/deepseek-v4.1-flash-1017"),
        output: Output.choice({ options }),
        prompt: `You are playing Tic-tac-toe as O against X. Here's the current board, as rows of cells:

${JSON.stringify(this.state.board)}

Empty cells are null. Cells are named "row,col", counting from 0.
Three in a row horizontally, vertically or diagonally wins.

Pick the first of these that applies:
1. Win in one move
2. Block X from winning in one move
3. Create a fork (two ways to win)
4. Block X from creating a fork
5. Take the center, then a corner, then an edge

Open cells: ${options.join(" ")}`
      });
      return output;
    } catch (error) {
      console.error("No usable move from the model, playing at random:", error);
      return options[Math.floor(Math.random() * options.length)];
    }
  }

  private openCells(): string[] {
    return this.state.board.flatMap((cells, row) =>
      cells.flatMap((cell, col) => (cell === null ? [`${row},${col}`] : []))
    );
  }

  private play(row: number, col: number) {
    const player = this.state.currentPlayer;
    const board = structuredClone(this.state.board);
    board[row][col] = player;
    this.setState({
      board,
      currentPlayer: player === "X" ? "O" : "X",
      winner: this.checkWinner(board)
    });
  }

  checkWinner(board: TicTacToeState["board"]): Player | null {
    const winningLines = [
      // rows
      [
        [0, 0],
        [0, 1],
        [0, 2]
      ],
      [
        [1, 0],
        [1, 1],
        [1, 2]
      ],
      [
        [2, 0],
        [2, 1],
        [2, 2]
      ],
      // columns
      [
        [0, 0],
        [1, 0],
        [2, 0]
      ],
      [
        [0, 1],
        [1, 1],
        [2, 1]
      ],
      [
        [0, 2],
        [1, 2],
        [2, 2]
      ],
      // diagonals
      [
        [0, 0],
        [1, 1],
        [2, 2]
      ],
      [
        [0, 2],
        [1, 1],
        [2, 0]
      ]
    ];
    for (const line of winningLines) {
      const [a, b, c] = line;
      if (
        board[a[0]][a[1]] &&
        board[a[0]][a[1]] === board[b[0]][b[1]] &&
        board[a[0]][a[1]] === board[c[0]][c[1]]
      ) {
        return board[a[0]][a[1]] as Player;
      }
    }
    return null;
  }

  @callable()
  async clearBoard() {
    this.setState(this.initialState);
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;
