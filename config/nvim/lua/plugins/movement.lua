return {
  {
    "m4xshen/hardtime.nvim",
    lazy = false,
    dependencies = { "MunifTanjim/nui.nvim" },
    opts = {},
  },
  {
    "tris203/precognition.nvim",
    opts = {
      targetedMotionHints = { enabled = false },
    },
  },
  {
    "sphamba/smear-cursor.nvim",
    opts = {},
  },
  {
    "folke/flash.nvim",
    opts = {
      modes = {
        char = {
          enabled = false,
        },
      },
    },
  },
}
