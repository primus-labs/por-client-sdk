module.exports = {
  transform: {
    "^.+\\.ts$": ["ts-jest", {
      tsconfig: { module: "CommonJS", rootDir: ".", importHelpers: false },
    }],
  },
  moduleNameMapper: { "^(\\.{1,2}/.*)\\.js$": "$1" },
};
